import assert from "node:assert/strict";
import test from "node:test";
import { RollCompanionControlPlaneClient } from "./roll-control-plane.ts";

test("control plane client sends Bearer auth for enrollment, confirmation, and revocation", async () => {
  const requests: Array<{ url: string; method: string; auth: string | null; body: string | null }> =
    [];
  const accessToken = "eyJ.secret-access-token.sig";
  const pairingCode = "one-time-pairing-code-secret";

  const client = new RollCompanionControlPlaneClient({
    auth: {
      getIssuer: () => "https://roll.duliday.com/",
      getAccessToken: async () => accessToken,
    },
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : null,
      });

      const url = String(input);
      if (url.endsWith("/api/companion/enrollments")) {
        return new Response(
          JSON.stringify({
            code: pairingCode,
            workspaceId: "22222222-2222-4222-8222-222222222222",
            expiresAt: "2026-12-22T12:15:00.000Z",
            relayHost: "sponge-mcp.duliday.com",
          }),
          { status: 201 },
        );
      }

      if (url.endsWith("/confirm")) {
        return new Response(JSON.stringify({ workspace: { status: "paired" } }), { status: 200 });
      }

      if (init?.method === "DELETE") {
        return new Response(JSON.stringify({ error: "WORKSPACE_NOT_FOUND" }), { status: 404 });
      }

      return new Response("not found", { status: 404 });
    },
  });

  const ticket = await client.requestEnrollment({
    deviceName: "Work Mac",
    workspacePath: "/Users/alice/project",
    platform: "darwin",
  });
  assert.equal(ticket.code, pairingCode);
  assert.equal(ticket.workspaceId, "22222222-2222-4222-8222-222222222222");
  assert.equal(ticket.relayHost, "sponge-mcp.duliday.com");

  await client.confirmWorkspace({
    workspaceId: "22222222-2222-4222-8222-222222222222",
    deviceId: "11111111-1111-4111-8111-111111111111",
    deviceName: "Work Mac",
    workspacePath: "/Users/alice/project",
    platform: "darwin",
  });

  const revoked = await client.revokeWorkspace("22222222-2222-4222-8222-222222222222");
  assert.equal(revoked, true);

  assert.equal(requests.length, 3);
  assert.equal(requests[0]?.url, "https://roll.duliday.com/api/companion/enrollments");
  assert.equal(requests[0]?.method, "POST");
  assert.equal(requests[0]?.auth, `Bearer ${accessToken}`);
  assert.equal(
    requests[1]?.url,
    "https://roll.duliday.com/api/companion/workspaces/22222222-2222-4222-8222-222222222222/confirm",
  );
  assert.equal(
    requests[2]?.url,
    "https://roll.duliday.com/api/companion/workspaces/22222222-2222-4222-8222-222222222222",
  );
  assert.equal(requests[2]?.method, "DELETE");
});

test("control plane client maps 401 to re-login guidance without leaking tokens", async () => {
  const accessToken = "secret-expired-jwt-token";
  const client = new RollCompanionControlPlaneClient({
    auth: {
      getIssuer: () => "https://roll.duliday.com",
      getAccessToken: async () => accessToken,
    },
    fetch: async () =>
      new Response(JSON.stringify({ error: "UNAUTHORIZED", message: "token expired" }), {
        status: 401,
      }),
  });

  await assert.rejects(client.requestEnrollment({ deviceName: "Mac" }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /roll login/);
    assert.equal(error.message.includes(accessToken), false);
    return true;
  });
});
