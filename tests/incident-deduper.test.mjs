import assert from "node:assert/strict";
import test from "node:test";
import { createIncidentDeduper, INCIDENT_CAPACITY, FALLBACK_CAPACITY, FALLBACK_TTL_MS } from "../dist/server.js";

const incident = (id, attempt = 1) => ({ sessionID: "session", operationalID: `message:${id}`, attempt });

async function committedClaim(deduper, ...args) {
  const reservation = await deduper.claim(...args);
  reservation?.commit();
  return !!reservation;
}

test("stable reservations survive time and evict least recently used identities at the explicit capacity", async () => {
  assert.equal(INCIDENT_CAPACITY, 16_384);
  let now = 0;
  const deduper = createIncidentDeduper(() => now);
  for (let id = 0; id < INCIDENT_CAPACITY; id += 1) assert.equal(await committedClaim(deduper, incident(id)), true);
  now += 86_400_000;
  assert.equal(await committedClaim(deduper, incident(0)), false);
  assert.equal(await committedClaim(deduper, incident(INCIDENT_CAPACITY)), true);
  assert.equal(await committedClaim(deduper, incident(0)), false);
  assert.equal(await committedClaim(deduper, incident(1)), true, "the least recently used identity was evicted");
});

test("weak reservations expire and have their own bound without evicting stable identities", async () => {
  assert.equal(FALLBACK_CAPACITY, 1_024);
  assert.equal(FALLBACK_TTL_MS, 10_000);
  let now = 0;
  const deduper = createIncidentDeduper(() => now);
  const weak = (id) => ({ sessionID: `session-${id}`, message: "usage limit" });
  await committedClaim(deduper, incident("stable"));
  for (let id = 0; id < FALLBACK_CAPACITY; id += 1) assert.equal(await committedClaim(deduper, weak(id)), true);
  assert.equal(await committedClaim(deduper, weak(0)), false);
  assert.equal(await committedClaim(deduper, weak(FALLBACK_CAPACITY)), true);
  assert.equal(await committedClaim(deduper, weak(0)), true);
  assert.equal(await committedClaim(deduper, incident("stable")), false);
  assert.equal(await committedClaim(deduper, weak(0)), false);
  now += FALLBACK_TTL_MS;
  assert.equal(await committedClaim(deduper, weak(0)), true);
});

test("stable identity ignores event phase, error class, and inferred provider, but distinguishes attempts and databases", async () => {
  const deduper = createIncidentDeduper();
  assert.equal(await committedClaim(deduper, incident("one"), "db-one"), true);
  assert.equal(
    await committedClaim(deduper, { ...incident("one"), providerID: "openai", eventType: "session.step.failed", name: "quota" }, "db-one"),
    false,
  );
  assert.equal(await committedClaim(deduper, incident("one", 2), "db-one"), true);
  assert.equal(await committedClaim(deduper, incident("one"), "db-two"), true);
  assert.equal(await committedClaim(deduper, { ...incident("one"), sessionID: "another" }, "db-one"), true);
});

test("phases without an attempt use the recent message reservation without suppressing a new explicit attempt", async () => {
  const deduper = createIncidentDeduper();
  assert.equal(await committedClaim(deduper, incident("one")), true);
  assert.equal(await committedClaim(deduper, { operationalID: "message:one", sessionID: "session" }), false);
  assert.equal(await committedClaim(deduper, incident("one", 2)), true);
});

test("an unidentified message phase arriving first is attributed to the next explicit attempt", async () => {
  const deduper = createIncidentDeduper();
  assert.equal(await committedClaim(deduper, { operationalID: "message:one", sessionID: "session" }), true);
  assert.equal(await committedClaim(deduper, incident("one")), false);
  assert.equal(await committedClaim(deduper, incident("one", 2)), true);
});

test("pending claims wait for release and only committed claims consume the incident", async () => {
  const deduper = createIncidentDeduper();
  const first = await deduper.claim(incident("one"));
  let granted = false;
  const next = deduper.claim(incident("one")).then((reservation) => {
    granted = true;
    return reservation;
  });
  await Promise.resolve();
  assert.equal(granted, false);
  first.release();
  first.commit(); // A released unknown-provider incident must not be reinstated by finally.
  const second = await next;
  assert.ok(second);
  second.commit();
  second.release();
  assert.equal(await deduper.claim(incident("one")), undefined);
});

test("cancellation while waiting does not consume a released incident", async () => {
  const deduper = createIncidentDeduper();
  const first = await deduper.claim(incident("one"));
  const controller = new AbortController();
  const canceled = deduper.claim(incident("one"), "", controller.signal);
  const next = deduper.claim(incident("one"));
  controller.abort();
  first.release();
  assert.equal(await canceled, undefined);
  const last = await next;
  assert.ok(last);
  last.commit();
  assert.equal(await deduper.claim(incident("one")), undefined);
});
