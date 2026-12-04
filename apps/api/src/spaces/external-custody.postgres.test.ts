import { randomUUID } from "node:crypto";
import {
  externalDatabaseFixture,
  postgresAvailable,
} from "@rakazo/adapters/external-execution-test-support";
import { deferred } from "@rakazo/core/test-async";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { claimSpaceDeletionForMember, releaseSpaceDeletionClaim, runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccountContent, deleteOrganization } from "../account/account-deletion.js";
import { assertNoExternalExecutionRows } from "../cli/space-transfer/transfer-export.js";
import type { SpaceDeletionDeps } from "./space-deletion.js";
import { deleteSpaceWithContent } from "./space-deletion.js";

const describePostgres = postgresAvailable ? describe : describe.skip;
describePostgres("retained external execution deletion custody (PostgreSQL)", () => {
  let f: Awaited<ReturnType<typeof externalDatabaseFixture>>;
  const extraOrganizations: string[] = [];
  beforeEach(async () => {
    f = await externalDatabaseFixture();
    await f.enable();
    const space = await f.db.space.findUniqueOrThrow({ where: { id: f.a.spaceId } });
    await f.db.spaceMember.create({
      data: {
        id: randomUUID(),
        organizationId: space.organizationId,
        spaceId: f.b.spaceId,
        userId: f.a.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
  });
  afterEach(async () => {
    for (const id of extraOrganizations.splice(0))
      await f.db.organization.deleteMany({ where: { id } });
    await f?.close();
  });
  function dependencies() {
    const calls = {
      destroy: vi.fn(),
      disconnectSpace: vi.fn(),
      disconnectUser: vi.fn(),
      remove: vi.fn(),
      billing: vi.fn(),
      resolve: vi.fn(async () => null),
    };
    const deps = {
      prisma: f.app.prisma,
      jobs: f.jobs,
      sandbox: { destroy: calls.destroy },
      home: {},
      memoryProviders: { resolve: calls.resolve },
      artifacts: { remove: calls.remove },
      dataDir: "/tmp/ea-custody-fixture",
      meetingCalendar: {
        disconnectSpace: calls.disconnectSpace,
        disconnectUser: calls.disconnectUser,
      },
      billing: {
        cancelForDeletedUser: calls.billing,
        cancelOrganizationSubscriptions: calls.billing,
      },
      events: {},
      connectors: {},
    } as unknown as SpaceDeletionDeps &
      Parameters<typeof deleteAccountContent>[0] &
      Parameters<typeof deleteOrganization>[0];
    return { deps, calls };
  }
  const deletionInput = () => ({
    currentSpaceId: f.b.spaceId,
    userId: f.a.userId,
    spaceId: f.a.spaceId,
  });

  it.each(["space", "account", "organization"] as const)(
    "refuses normal %s deletion before any claims or provider teardown and preserves usable content",
    async (route) => {
      if (route !== "space") await f.enable(f.b);
      const receipt = await f.admit({ actor: route === "space" ? f.a : f.b });
      const org = await f.db.space.findUniqueOrThrow({ where: { id: f.a.spaceId } });
      if (route !== "space")
        await f.db.member.deleteMany({
          where: { organizationId: org.organizationId, userId: f.b.userId },
        });
      if (route === "organization") {
        const id = `ea-kept-${randomUUID()}`;
        extraOrganizations.push(id);
        await f.db.organization.create({
          data: { id, slug: id, name: "Kept", createdAt: new Date() },
        });
        await f.db.member.create({
          data: {
            id: randomUUID(),
            organizationId: id,
            userId: f.a.userId,
            role: "owner",
            createdAt: new Date(),
          },
        });
        await f.db.space.create({
          data: { id: `${id}-space`, organizationId: id, name: "Kept", isDefault: true },
        });
      }
      await f.db.computer.updateMany({
        where: { spaceId: { in: [f.a.spaceId, f.b.spaceId] } },
        data: { providerRef: "disposable-fixture-handle" },
      });
      const before = {
        bots: await f.db.bot.findMany({ orderBy: { id: "asc" } }),
        threads: await f.db.thread.findMany({ orderBy: { id: "asc" } }),
        computers: await f.db.computer.findMany({ orderBy: { id: "asc" } }),
      };
      const { deps, calls } = dependencies();
      const deleting =
        route === "space"
          ? f.tenant(f.a, () =>
              deleteSpaceWithContent(deps, { ...f.a, spaceId: f.b.spaceId }, f.a.spaceId),
            )
          : runAsSystem("exercise whole-scope retained custody preflight", () =>
              route === "account"
                ? deleteAccountContent(deps, f.a.userId)
                : deleteOrganization(deps, f.a.userId, org.organizationId),
            );
      await expect(deleting).rejects.toMatchObject({
        kind: "CONFLICT",
        code: "external_execution_custody",
      });
      for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
      expect(await f.db.bot.findMany({ orderBy: { id: "asc" } })).toEqual(before.bots);
      expect(await f.db.thread.findMany({ orderBy: { id: "asc" } })).toEqual(before.threads);
      expect(await f.db.computer.findMany({ orderBy: { id: "asc" } })).toEqual(before.computers);
      for (const spaceId of [f.a.spaceId, f.b.spaceId])
        expect(await f.db.space.findUniqueOrThrow({ where: { id: spaceId } })).toMatchObject({
          deletingAt: null,
          deletionClaimId: null,
          deletionAttemptId: null,
        });
      expect(await f.db.externalExecution.count()).toBe(1);
      const usable = await f.admit({ toolCallId: "still-usable" });
      expect(usable.state).toBe("requested");
      if (route === "space") expect(usable.executionId).toBe(receipt.executionId);
    },
  );

  it("refuses source export or deletion when a selected Space retains an execution receipt", async () => {
    await f.admit();
    const client = await f.owner.pool.connect();
    try {
      await expect(
        assertNoExternalExecutionRows(client, { spaceIds: [f.a.spaceId] }),
      ).rejects.toThrow("execution receipts retain custody");
      await expect(
        assertNoExternalExecutionRows(client, { spaceIds: [f.b.spaceId] }),
      ).resolves.toBeUndefined();
    } finally {
      client.release();
    }
  });

  it("completes normal Space deletion when no receipt retains custody", async () => {
    await f.db.bot.deleteMany({ where: { spaceId: f.a.spaceId } });
    await f.db.computer.deleteMany({ where: { spaceId: f.a.spaceId } });
    const { deps } = dependencies();
    await f.tenant(f.a, () =>
      deleteSpaceWithContent(deps, { spaceId: f.b.spaceId, userId: f.a.userId }, f.a.spaceId),
    );
    expect(await f.db.space.findUnique({ where: { id: f.a.spaceId } })).toBeNull();
    expect(await f.db.space.findUnique({ where: { id: f.b.spaceId } })).not.toBeNull();
  });

  it("refuses deletion when concurrent admission commits before the custody lock is available", async () => {
    const held = deferred();
    const release = deferred();
    const admitting = f.admit({
      dependencies: {
        ...f.deps,
        seam: async (point) => {
          if (point === "admission_locked") {
            held.resolve();
            await release.promise;
          }
        },
      },
    });
    await held.promise;
    const checking = deferred();
    const client = new Proxy(f.app.prisma, {
      get(target, key) {
        if (key === "$transaction")
          return async (
            work: (tx: Prisma.TransactionClient) => Promise<unknown>,
            options: unknown,
          ) =>
            target.$transaction(
              async (tx) => {
                const proxy = new Proxy(tx, {
                  get(t, k) {
                    const value = Reflect.get(t, k);
                    if (k === "$queryRaw")
                      return (...args: unknown[]) => {
                        const sql = Array.isArray(args[0]) ? args[0].join(" ") : "";
                        if (sql.includes("SELECT id FROM spaces") && sql.includes("FOR UPDATE"))
                          checking.resolve();
                        return Reflect.apply(value, t, args);
                      };
                    return typeof value === "function" ? value.bind(t) : value;
                  },
                });
                return work(proxy);
              },
              options as Parameters<PrismaClient["$transaction"]>[1],
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const deleting = f.tenant(f.a, () => claimSpaceDeletionForMember(client, deletionInput()));
    const refused = expect(deleting).rejects.toMatchObject({ code: "external_execution_custody" });
    try {
      await checking.promise;
    } finally {
      release.resolve();
    }
    await admitting;
    await refused;
    expect(
      (await f.db.space.findUniqueOrThrow({ where: { id: f.a.spaceId } })).deletingAt,
    ).toBeNull();
  });

  it("refuses admission when deletion commits its claim before admission obtains the Space lock", async () => {
    const written = deferred();
    const release = deferred();
    const client = new Proxy(f.app.prisma, {
      get(target, key) {
        if (key === "$transaction")
          return (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: unknown) =>
            target.$transaction(
              async (tx) =>
                work(
                  new Proxy(tx, {
                    get(t, k) {
                      const value = Reflect.get(t, k);
                      if (k === "space")
                        return new Proxy(value, {
                          get(delegate, method) {
                            const fn = Reflect.get(delegate, method);
                            if (method === "updateMany")
                              return async (...args: unknown[]) => {
                                const result = await Reflect.apply(fn, delegate, args);
                                written.resolve();
                                await release.promise;
                                return result;
                              };
                            return typeof fn === "function" ? fn.bind(delegate) : fn;
                          },
                        });
                      return typeof value === "function" ? value.bind(t) : value;
                    },
                  }),
                ),
              options as Parameters<PrismaClient["$transaction"]>[1],
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const deleting = f.tenant(f.a, () => claimSpaceDeletionForMember(client, deletionInput()));
    await written.promise;
    const attempting = deferred();
    const admissionClient = new Proxy(f.app.prisma, {
      get(target, key) {
        if (key === "$transaction")
          return (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: unknown) =>
            target.$transaction(
              async (tx) =>
                work(
                  new Proxy(tx, {
                    get(t, k) {
                      const value = Reflect.get(t, k);
                      if (k === "$queryRaw")
                        return (...args: unknown[]) => {
                          const sql = Array.isArray(args[0]) ? args[0].join(" ") : "";
                          if (sql.includes("SELECT id FROM spaces") && sql.includes("FOR SHARE"))
                            attempting.resolve();
                          return Reflect.apply(value, t, args);
                        };
                      return typeof value === "function" ? value.bind(t) : value;
                    },
                  }),
                ),
              options as Parameters<PrismaClient["$transaction"]>[1],
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const admitting = f.admit({ dependencies: { ...f.deps, prisma: admissionClient } });
    const refused = expect(admitting).rejects.toMatchObject({
      code: "external_admission_disabled",
    });
    try {
      await attempting.promise;
    } finally {
      release.resolve();
    }
    const claim = await deleting;
    await refused;
    expect(await f.db.externalExecution.count()).toBe(0);
    await f.tenant(f.a, () =>
      releaseSpaceDeletionClaim(f.app.prisma, { ...deletionInput(), claimId: claim.claimId }),
    );
  });
});
