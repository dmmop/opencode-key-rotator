import assert from "node:assert/strict";
import { RotationRpc } from "../dist/rpc.js";

export function rpcFixture() {
  const listeners = new Set();
  const notices = [];
  let registrations = 0;
  const client = {
    rpc(definition) {
      assert.equal(definition, RotationRpc);
      return {
        events: {
          on(name, listener) {
            assert.equal(name, "rotated");
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      };
    },
  };
  const rpc = {
    async register(definition, methods) {
      assert.equal(definition, RotationRpc);
      assert.deepEqual(methods, {});
      registrations += 1;
      let disposed = false;
      return {
        events: {
          async emit(name, data) {
            assert.equal(name, "rotated");
            assert.equal(disposed, false);
            notices.push(data);
            for (const listener of listeners) listener({ type: "rpc.opencode-key-rotator.rotated", data });
          },
        },
        async dispose() {
          if (disposed) return;
          disposed = true;
          registrations -= 1;
        },
      };
    },
  };
  return { client, rpc, notices, listeners, registrations: () => registrations };
}
