import type { Rpc } from "@opencode/plugin/rpc";

export type RotationNotice = {
  eventID: string;
  timestamp: string;
  providerID: string;
  previousAlias: string;
  activeAlias: string;
};

// SDK 2.0.2 Rpc.define returns its input unchanged (only checking method error names).
// This event-only portable definition must remain SDK-free at runtime for local TUI loading.
export const RotationRpc = {
  id: "opencode-key-rotator",
  methods: {},
  events: {
    rotated: {
      schema: {
        type: "object",
        properties: {
          eventID: { type: "string" },
          timestamp: { type: "string" },
          providerID: { type: "string" },
          previousAlias: { type: "string" },
          activeAlias: { type: "string" },
        },
        required: ["eventID", "timestamp", "providerID", "previousAlias", "activeAlias"],
        additionalProperties: false,
      },
    },
  },
} as const satisfies Rpc.PortableDefinition;

// JSON Schema RPC values are unknown to TypeScript, even after transport validation.
export function isRotationNotice(value: unknown): value is RotationNotice {
  return (
    typeof value === "object" &&
    value !== null &&
    ["eventID", "timestamp", "providerID", "previousAlias", "activeAlias"].every(
      (key) => typeof (value as Record<string, unknown>)[key] === "string",
    )
  );
}
