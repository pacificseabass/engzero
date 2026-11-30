import { afterEach, describe, expect, it, vi } from "vitest";

import { LeaseService } from "../../../src/consumers/lease/leaseService.js";
import { createRuntime } from "../../../src/runtime/createRuntime.js";
import { runDoctor } from "../../../src/runtime/doctor.js";
import { createLogFixture } from "../../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];
const MINUTE = 60_000;

afterEach(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
});

async function fixture(): Promise<Fixture> {
  const created = await createLogFixture();
  fixtures.push(created);

  return created;
}

describe("LeaseService", () => {
  it("walks the two-session story: claim, refusal, expiry, takeover, late write", async () => {
    const { clock, leases: first, open, changeSets, projects } = await fixture();
    const second = open({ session: "s2" });
    await projects.init({ projectId: "demo" });
    const changeSet = await changeSets.create({ projectId: "demo", goal: "Shared work", source: "cli" });
    const branch = "branch/feature-x";
    const record = `cs/${changeSet.id}`;

    // The first session claims the branch and the change set.
    expect(await first.claim(branch)).toMatchObject({ held: true, holder: "test:s1@alpha" });
    expect(await first.claim(record)).toMatchObject({ held: true });

    // The second is refused, and shown who holds it and until when.
    const refused = await second.leases.claim(branch);
    expect(refused).toMatchObject({
      held: false,
      holder: "test:s1@alpha",
      flags: ["lease-held"],
    });
    expect(refused.expiresAt).toEqual(expect.any(String));
    expect((await second.leases.who()).map((lease) => [lease.resource, lease.holder])).toEqual([
      [branch, "test:s1@alpha"],
      [record, "test:s1@alpha"],
    ]);

    // The holder heartbeats for a while, then stops.
    clock.advance(4 * MINUTE);
    expect(await first.heartbeat(branch)).toMatchObject({ held: true });
    expect(await first.heartbeat(record)).toMatchObject({ held: true });

    // Just before the TTL the lease still stands.
    clock.advance(9 * MINUTE);
    expect(await second.leases.claim(branch)).toMatchObject({ held: false, flags: ["lease-held"] });

    // At the TTL it is gone, with no takeover negotiated in prose.
    clock.advance(2 * MINUTE);
    expect(await second.leases.who()).toEqual([]);
    expect(await second.leases.claim(branch)).toMatchObject({ held: true, holder: "test:s2@alpha" });
    expect(await second.leases.claim(record)).toMatchObject({ held: true });

    // The expired holder carries on regardless. Its heartbeat is refused, and
    // its write to the change set lands, flagged.
    expect(await first.heartbeat(branch)).toMatchObject({
      held: false,
      holder: "test:s2@alpha",
      flags: ["not-holder"],
    });
    const late = await changeSets.appendEvent(changeSet.id, { type: "note", message: "still here" });
    expect(late.events.at(-1)).toMatchObject({
      message: "still here",
      flags: ["writes-to-held-resource"],
    });
    // The new holder's writes are clean.
    const clean = await second.changeSets.appendEvent(changeSet.id, { type: "note", message: "mine now" });
    expect(clean.events.at(-1)?.flags).toBeUndefined();
  });

  it("flags a write to a change set whose branch someone else holds", async () => {
    const { leases, open, projects, changeSets } = await fixture();
    const second = open({ session: "s2" });
    await projects.init({ projectId: "demo" });
    const changeSet = await changeSets.create({
      projectId: "demo",
      goal: "On a branch",
      source: "cli",
      links: { branch: "feature-x" },
    });

    await second.leases.claim("branch/feature-x");
    const written = await changeSets.setStatus(changeSet.id, "planning");
    expect(written.events.at(-1)?.flags).toEqual(["writes-to-held-resource"]);

    // Once released, writes are clean again.
    await second.leases.release("branch/feature-x");
    const after = await changeSets.addPlanItem(changeSet.id, "Carry on");
    expect(after.events.at(-1)?.flags).toBeUndefined();
    expect(await leases.who()).toEqual([]);
  });

  it("releases and transfers explicitly", async () => {
    const { leases, open } = await fixture();
    const second = open({ session: "s2" });

    await leases.claim("pr/8912");
    expect(await leases.transfer("pr/8912", "test:s2@alpha")).toMatchObject({
      held: false,
      holder: "test:s2@alpha",
      flags: [],
    });
    expect(await second.leases.heartbeat("pr/8912")).toMatchObject({ held: true });
    expect(await second.leases.release("pr/8912")).toMatchObject({ held: false, holder: null, flags: [] });
    expect(await leases.get("pr/8912")).toMatchObject({ holder: null });
    expect(await leases.get("never/claimed")).toBeNull();
    // Releasing what is not held is recorded and says why.
    expect(await leases.release("pr/8912")).toMatchObject({ held: false, flags: ["not-holder"] });
  });

  it("records the tier of each lease entry", async () => {
    const { leases, engine } = await fixture();
    await leases.claim("cs/1");
    await leases.heartbeat("cs/1");
    await leases.release("cs/1");

    const page = await engine.query({ target: "lease/cs/1", limit: 10 });
    // Renewals do not need to outlive the snapshot that folds them in.
    expect(page.entries.map((item) => [item.entry.kind, item.entry.tier])).toEqual([
      ["claim", "session"],
      ["heartbeat", "ephemeral"],
      ["release", "session"],
    ]);
  });

  it("renews a short lease before its TTL, including after a refused transfer", async () => {
    const { engine } = await fixture();
    const leases = new LeaseService(engine, { heartbeatMs: 60_000 });
    const schedule = vi.spyOn(globalThis, "setInterval");
    const cancel = vi.spyOn(globalThis, "clearInterval");
    try {
      await leases.claim("pr/1", { ttlMs: 20_000 });
      expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 10_000);
      const timer = schedule.mock.results.at(-1)?.value;
      expect(await leases.transfer("pr/1", "")).toMatchObject({ held: true, flags: ["invalid-transfer"] });
      expect(cancel).not.toHaveBeenCalledWith(timer);
    } finally {
      leases.stop();
      schedule.mockRestore();
      cancel.mockRestore();
    }
  });

  it("renews held leases on a timer until they are released", async () => {
    const { engine } = await fixture();
    const leases = new LeaseService(engine, { heartbeatMs: 15, ttlMs: 60 * MINUTE });
    await leases.claim("cs/1");
    const heartbeats = async () =>
      (await engine.query({ target: "lease/cs/1", kinds: ["heartbeat"], limit: 100 })).entries.length;

    await expect.poll(heartbeats, { timeout: 2000 }).toBeGreaterThanOrEqual(2);
    await leases.release("cs/1");
    const afterRelease = await heartbeats();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(await heartbeats()).toBe(afterRelease);
    leases.stop();
  });

  it("warns in doctor about a long lease whose holder has gone quiet", async () => {
    const { engine, stateDir, vault } = await fixture();
    // The fixture's clock is months in the past. A year-long claim made then
    // is still live now, held by a writer nobody has heard from since.
    await engine.emit({
      target: "lease/migration-range/0400-0499",
      kind: "claim",
      body: { ttlMs: 2 * 365 * 24 * 60 * MINUTE },
    });
    await engine.close();

    const report = await runDoctor(
      createRuntime({
        agent: { name: "engzero", timezone: "UTC" },
        state: { type: "log", path: stateDir },
        vaults: [vault],
        projects: {},
      }).config,
    );

    expect(report.warnings).toContainEqual(
      expect.stringMatching(/^migration-range\/0400-0499 is held by test:s1@alpha, which has written nothing since /),
    );
  });
});
