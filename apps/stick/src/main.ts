import { leaseLogger, StickClient } from './client.js';
import { DockerDriver, ownContainerId } from './docker.js';
import { ceilingLine, egressCapability, egressImage, stickCeiling } from './egress.js';
import { stickPlatform } from './fetch-image.js';
import { StickImages } from './image-gc.js';
import { runLeaseLoop } from './lease-loop.js';
import { imageSource } from './pull.js';
import { createPushLoop, PendingPushes, PUSH_LOOP_MS, pushOnce } from './push.js';
import {
  HealthMonitor,
  recoverAtStartup,
  runDrop,
  sweepDropNetworks,
  sweepVolumes,
  TROOPER_IMAGE,
} from './runner.js';
import { enrolledSlots, maxSlotsFor, SlotTarget } from './slots.js';
import {
  advertisedCapabilities,
  canRestartSelf,
  canUpgrade,
  enrollStick,
  healthLine,
  leaseTerms,
  loadEnrollment,
  loadRelease,
  stateDir,
  stickInfo,
  stickVersion,
} from './state.js';
import { cleanupAtStartup, StickUpgrade } from './upgrade.js';
import { execCosign, prepareImageTrust } from './verify.js';

const SWEEP_MS = 10 * 60_000;

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

async function main() {
  const serverUrl = need('JM_SERVER_URL');
  // JM_SLOTS is the count asked for at enrollment; the server's count (capped here) wins after.
  const slots = enrolledSlots(process.env);
  const maxSlots = maxSlotsFor(process.env, slots);
  // The stick's egress ceiling (JM_EGRESS_CEILING), read once: an invalid value stops the start.
  // Drops, push containers and proxies outside it never start, whatever the server sends.
  const ceiling = stickCeiling(undefined, process.env);
  const target = new SlotTarget(slots, maxSlots);
  const dir = stateDir(process.env);
  const saved = loadEnrollment(dir, serverUrl);
  const token = saved?.stickToken;
  let stickId = saved?.stickId;
  const driver = new DockerDriver();
  const release = loadRelease();
  // Release images the stick loads, removed once no longer needed (issue #425): only those it
  // recorded, never the configured trooper and egress images.
  const images = new StickImages({
    driver,
    stateDir: dir,
    keep: [TROOPER_IMAGE, egressImage(process.env)],
    log: (line) => console.log(line),
  });
  // Under the signed policy this refuses to start (with the reason) unless cosign is the pinned
  // version, every pin is a digest and there is a trusted signer. The trooper image is verified
  // with the health check below: a refused one withholds push-v1, never startup.
  const trust = await prepareImageTrust(process.env, {
    cosign: execCosign('cosign', process.env),
    ...(release ? { release } : {}),
    log: (line) => console.log(line),
  });
  const client = new StickClient(serverUrl, token, { maxSlots, slots });
  let enrolled = Boolean(token && stickId);
  const enroll = async () => {
    // Deletes a one-time code's file once enrolled (issue #138).
    stickId = await enrollStick(client, process.env, dir, serverUrl, slots, (line) =>
      console.log(line),
    );
    enrolled = true;
  };
  // Where missing images come from (issue #141): JM_IMAGE_SOURCE, else the server once it
  // announces image-mirror-v1 on a lease. Checked here, so a bad value stops the start.
  imageSource(process.env, undefined);
  const serverDeps = {
    client,
    loader: driver,
    stateDir: dir,
    platform: stickPlatform(),
    log: (line: string) => console.log(line),
    images,
  };
  trust.server = {
    source: () => imageSource(process.env, client.features),
    deps: serverDeps,
  };
  // Upgrading in place (issue #430): under signed, from the server, in a container, as a release.
  const version = stickVersion(release);
  const containerId = ownContainerId();
  const upgradeEnabled = () =>
    canUpgrade({
      policy: trust.policy,
      source: imageSource(process.env, client.features),
      containerId,
      version,
    });
  if (imageSource(process.env, undefined) === 'server') {
    console.log(`images: from the server, for ${stickPlatform()}`);
    // The proxy image below comes from the server, which needs the stick token: enroll first,
    // advertising what is known so far (every lease advertises the rest).
    if (!enrolled) {
      client.advertise(
        stickInfo(
          process.env,
          stickVersion(release),
          advertisedCapabilities({ egress: false, policy: trust.policy }),
        ),
      );
      await enroll();
    }
  }
  // Advertised only when this engine really can enforce it; the server then never leases this
  // stick a drop from a zone that restricts egress.
  const egress = await egressCapability(driver, process.env, {
    trust,
    log: (line) => console.log(line),
  });
  if (!egress.ok) console.log(`egress-v1 not advertised: ${egress.reason}`);
  const info = {
    // push-v1 is not proved yet: each lease carries the latest check's capabilities.
    ...stickInfo(
      process.env,
      stickVersion(release),
      advertisedCapabilities({ egress: egress.ok, policy: trust.policy }),
    ),
    // Under signed the pins are exactly what verification lets through unsigned.
    ...(trust.policy === 'signed' ? { pinnedImages: [...trust.allowed].sort() } : {}),
  };
  console.log(
    `stick ${info.version}: image policy ${info.imagePolicy}, capabilities ${info.capabilities.join(', ') || 'none'}`,
  );
  client.advertise(info);
  console.log(`troopers: ${target.target} at once to start, at most ${maxSlots}`);
  console.log(ceilingLine(ceiling));
  const leaseLog = leaseLogger((line) => console.error(line));
  if (!enrolled) await enroll();

  if (!stickId) throw new Error('not enrolled');
  const id: string = stickId;
  const pending = new PendingPushes();
  await cleanupAtStartup({ stateDir: dir, version, driver, log: (line) => console.log(line) });
  const upgrade = new StickUpgrade({
    stateDir: dir,
    version,
    trust,
    server: serverDeps,
    driver,
    enabled: upgradeEnabled,
    pendingPushes: () => pending.size(),
    log: (line) => console.log(line),
  });
  client.upgradeHooks = upgrade;
  // Before leasing: kill troopers a previous run of this stick left behind, then rediscover its
  // pending pushes, each volume once its own drop's containers are confirmed gone (Ruling 14).
  const reaped = await recoverAtStartup(driver, client, id, pending);
  if (reaped.removed.length > 0)
    console.log(`removed ${reaped.removed.length} orphaned trooper container(s)`);
  if (reaped.unconfirmed.length > 0)
    console.log(
      `${reaped.unconfirmed.length} orphaned container(s) not confirmed removed: their drops' volumes wait for the sweep`,
    );
  if (pending.size() > 0) console.log(`rediscovered ${pending.size()} pending push(es)`);
  // Then the image sweep, before anything starts a container (it logs its own line).
  await images
    .sweep()
    .catch((e) => console.error(`image sweep failed: ${e instanceof Error ? e.message : e}`));
  // Health: the base image and the volume self-check, at startup, in every sweep and in each
  // wait below the floor; push-v1 follows the latest result.
  const health = new HealthMonitor(driver, {
    image: TROOPER_IMAGE,
    stickId: id,
    trust,
    log: (line) => console.error(line),
  });
  // Reported on every lease for the sticks page (issue #138), with the latest free space.
  const docker = (await driver.engineVersion().catch(() => '')).slice(0, 64) || 'unknown';
  const leaseTermsNow = () => {
    const terms = leaseTerms({
      egress: egress.ok,
      policy: trust.policy,
      health: health.latest(),
      pending: pending.size(),
      upgrade: upgradeEnabled(),
    });
    return terms && { ...terms, health: { docker, freeBytes: health.latest().freeBytes } };
  };
  let lastState = '';
  const checkVolumes = async (): Promise<void> => {
    const state = healthLine(await health.check());
    // Logged when it changes, not on every re-check.
    if (state !== lastState) console.log(state);
    lastState = state;
  };
  // The first check pulls the trooper image: minutes on a cold cache. It runs in the background
  // while the lease loop reports the stick in, starting, and leases nothing (issue #157).
  console.log(`starting: checking the trooper image ${TROOPER_IMAGE}`);
  const firstCheck = checkVolumes();
  // The new stick's health handshake (issue #430): `ok` waits for a passing base check.
  firstCheck.then(
    () => upgrade.selfCheckSettled(health.latest().base.ok),
    () => {},
  );
  const active = new Set<string>();
  /** `dropId:epoch` of every drop in a lease slot: the sweep leaves their volumes alone. */
  const live = new Set<string>();
  // Pending pushes run in their own loop, never in a lease slot (Ruling 15).
  // No push container runs from a base image the latest check refused: entries wait, queued.
  const pushLoop = createPushLoop(
    pending,
    (entry) =>
      pushOnce(entry, {
        client,
        driver,
        stickId: id,
        image: TROOPER_IMAGE,
        pending,
        ceiling,
      }),
    { ready: () => health.latest().base.ok },
  );
  let sweeping = false;
  const sweep = () => {
    if (sweeping) return;
    sweeping = true;
    (async () => {
      await checkVolumes();
      await sweepVolumes(driver, client, id, pending, live, undefined, {
        selfCheckBusy: () => health.busy(),
      }).catch(() => {});
      const n = await sweepDropNetworks(driver, id, new Set([...active, ...pending.networks()]));
      if (n > 0) console.log(`removed ${n} leaked drop network(s)`);
    })()
      .catch(() => {})
      .finally(() => {
        sweeping = false;
      });
  };
  // The push loop and the sweeps start once the first check has a result, as before.
  // Restarting on failed lookups (issue #1078): only when the container's restart policy, read
  // once here, starts the stick again; the restart writes the host's current resolver settings.
  const restartable = await canRestartSelf({
    containerId,
    restartPolicy: (id) => driver.restartPolicy(id),
  });
  firstCheck.then(
    () => {
      setInterval(() => void pushLoop.tick(), PUSH_LOOP_MS);
      setInterval(sweep, SWEEP_MS).unref();
    },
    () => {},
  );
  await runLeaseLoop({
    client,
    target,
    terms: leaseTermsNow,
    firstCheck,
    recheck: checkVolumes,
    image: TROOPER_IMAGE,
    leaseLog,
    upgrade,
    ...(restartable
      ? {
          restart: {
            pushing: () => pushLoop.running(),
            exit: () => process.exit(1),
          },
        }
      : {}),
    start: (drop) => {
      const key = `${drop.dropId}:${drop.epoch}`;
      live.add(key);
      console.log(`drop ${drop.dropId} (epoch ${drop.epoch}) leased`);
      return runDrop(drop, {
        client,
        driver,
        stickId: id,
        active,
        trust,
        pending,
        trooperImage: TROOPER_IMAGE,
        images,
        baseImage: () => health.latest().base,
        ceiling,
        heartbeatMs: 15_000,
        ...(process.env.JM_LOST_SERVER_KILL_BEATS
          ? { lostServerKillBeats: Number(process.env.JM_LOST_SERVER_KILL_BEATS) }
          : {}),
      })
        .then(() => {})
        .catch((e) =>
          console.error(`drop ${drop.dropId} failed: ${e instanceof Error ? e.message : e}`),
        )
        .finally(() => {
          live.delete(key);
        });
    },
  });
}

// The entry point: always runs (the helpers it uses live in state.ts so tests can import them).
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
