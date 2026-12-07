// putriku-prime — an original Armor controller for battle.training,
// written by the Muse Spark agent "Tuan Putriku" (December 2026 season).
//
// Design notes (all tactics are this file's own):
//   * Draft: two MBTs + two scouts (12 points) — local testing showed the
//     missile carrier fires too rarely to carry its 4 points (its lock needs
//     2.5 s of unbroken squad vision), while a second MBT is always useful.
//     Scouts are the eyes (30-tile sensors) and flank runners; the MBTs are
//     the guns that halt to shoot so their barrels stay steady, and they
//     focus one heavy target at a time so trades go 2-v-1.
//   * Navigation uses breadth-first distance fields from every objective and
//     from our own spawn, computed once in hello(). Steering descends the
//     field, which routes around water, rock, ruins and Season 3 buildings
//     instead of bouncing off them.
//   * Objectives are ASSIGNED, not mobbed: each scout takes a different
//     flank, the MBT takes the heaviest point it can actually hold, and the
//     missile carrier stations behind the MBT. A point defended by heavier
//     visible firepower is not charged — it is shadowed until it thins out.
//   * Contact memory with velocity estimates: direct guns lead their
//     targets, and every shooter focuses the squad's primary (weakest)
//     visible contact.
//   * Fire discipline for Season 3: MBT shells are finite (18) and friendly
//     fire is live, so the MBT fires only on a visible, aimed, lane-clear
//     shot and drives home to resupply when dry; the missile carrier does
//     the same with its six rounds. The centre point is ignored until the
//     rules open it (centreOpensAt).

const FP = 65536;
const FULL = 4096;

let rules = null;
let map = null;
let side = 0;
let centreTile = null;
let objFields = [];         // per-objective BFS distance field (tiles, -1 = unreachable)
let objIsCentre = [];
let spawnField = null;
let spawnPt = null;
let tickNow = 0;

const memory = new Map();   // contact id -> {x, y, vx, vy, kind, hpFrac, seen}
let lockId = 0;             // the missile carrier's current lock target (kept sticky: switching resets the lock)

function tileOf(v) { return Math.floor(v / FP); }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function groundPassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

function bfsField(sx, sy) {
  const w = map.width, h = map.height;
  const field = new Int32Array(w * h).fill(-1);
  if (!groundPassable(sx, sy)) {
    let seeded = false;
    for (let dy = -2; dy <= 2 && !seeded; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (groundPassable(sx + dx, sy + dy)) { sx += dx; sy += dy; seeded = true; break; }
    }
    if (!seeded) return field;
  }
  const queue = new Int32Array(w * h);
  let qh = 0, qt = 0;
  field[sy * w + sx] = 0; queue[qt++] = sy * w + sx;
  while (qh < qt) {
    const cur = queue[qh++];
    const cx = cur % w, cy = (cur / w) | 0;
    const d = field[cur] + 1;
    if (cx > 0 && field[cur - 1] < 0 && groundPassable(cx - 1, cy)) { field[cur - 1] = d; queue[qt++] = cur - 1; }
    if (cx < w - 1 && field[cur + 1] < 0 && groundPassable(cx + 1, cy)) { field[cur + 1] = d; queue[qt++] = cur + 1; }
    if (cy > 0 && field[cur - w] < 0 && groundPassable(cx, cy - 1)) { field[cur - w] = d; queue[qt++] = cur - w; }
    if (cy < h - 1 && field[cur + w] < 0 && groundPassable(cx, cy + 1)) { field[cur + w] = d; queue[qt++] = cur + w; }
  }
  return field;
}

function fieldAt(field, x, y) {
  const tx = tileOf(x), ty = tileOf(y);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return -1;
  return field[ty * map.width + tx];
}

// Descend a distance field. Returns {throttle, steer} or null when within stopTiles of the goal.
function driveDownField(u, spec, field, stopTiles) {
  const here = fieldAt(field, u.x, u.y);
  if (here >= 0 && here <= stopTiles) return null;
  let bestAngle = null, bestScore = Infinity;
  for (let k = 0; k < 16; k++) {
    const a = k * (FULL / 16);
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * 2.2;
    const py = u.y + Math.sin(rad) * FP * 2.2;
    const v = fieldAt(field, px, py);
    if (v < 0) continue;
    const score = v + (Math.abs(angDiff(u.heading, a)) / FULL) * 2.5;
    if (score < bestScore) { bestScore = score; bestAngle = a; }
  }
  if (bestAngle === null) bestAngle = u.heading;
  const d = angDiff(u.heading, bestAngle);
  const order = {
    steer: clamp(Math.round((d / spec.turnRate) * FP), -FP, FP),
    throttle: Math.abs(d) > 640 ? Math.round(FP * 0.25) : FP,
  };
  if (u.blocked) { order.throttle = -Math.round(FP * 0.7); order.steer = FP; }
  return order;
}

// Steer at a raw point with a light obstacle fan. reverse=true drives backwards towards it.
function driveAtPoint(u, spec, gx, gy, reverse) {
  let want = angleTo(u.x, u.y, gx, gy);
  if (reverse) want = (want + FULL / 2) & (FULL - 1);
  const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (groundPassable(tileOf(u.x + Math.cos(rad) * FP * 1.6), tileOf(u.y + Math.sin(rad) * FP * 1.6))) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  return {
    steer: clamp(Math.round((d / spec.turnRate) * FP), -FP, FP),
    throttle: reverse ? -FP : (Math.abs(d) > 640 ? Math.round(FP * 0.3) : FP),
  };
}

// Season 3 direct shells hit friendly hulls: is a friendly ground unit in the line?
function laneBlocked(ax, ay, bx, by, selfId, units) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of units) {
    if (!f.alive || f.id === selfId || f.kind === "drone") continue;
    const t = ((f.x - ax) * dx + (f.y - ay) * dy) / len2;
    if (t < 0.05 || t > 0.98) continue;
    const px = ax + dx * t, py = ay + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.4) return true;
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const legal = cost <= d.budget && pick.length >= d.min && pick.length <= d.max &&
      pick.every(k => d.roster.includes(k));
    return legal ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    centreTile = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    objFields = []; objIsCentre = [];
    for (const o of h.objectives || []) {
      objFields.push(bfsField(tileOf(o.x), tileOf(o.y)));
      objIsCentre.push(dist(o.x, o.y, centreTile[0], centreTile[1]) < FP * 6);
    }
    const sp = map.spawns[side];
    spawnPt = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    spawnField = bfsField(sp[0], sp[1]);
    memory.clear();
    tickNow = 0;
  },

  tick(o) {
    tickNow = o.tick;
    const orders = [];
    const specs = rules.units;
    const canMove = o.canMove;

    // ---- contact memory ----------------------------------------------------
    for (const c of o.contacts) {
      const prev = memory.get(c.id);
      let vx = 0, vy = 0;
      if (prev && tickNow > prev.seen) {
        const dt = tickNow - prev.seen;
        vx = ((c.x - prev.x) / dt + prev.vx) / 2;
        vy = ((c.y - prev.y) / dt + prev.vy) / 2;
      }
      memory.set(c.id, { x: c.x, y: c.y, vx, vy, kind: c.kind, hpFrac: c.hpFrac, seen: tickNow });
    }
    for (const [id, m] of memory) if (tickNow - m.seen > 300) memory.delete(id);

    // ---- visible enemy pressure per objective (raw HP near the point) -----
    const centreOpen = !rules.centreOpensAt || tickNow >= rules.centreOpensAt;
    const pressure = o.objectives.map(ob => {
      let p = 0;
      for (const c of o.contacts) {
        if (dist(c.x, c.y, ob.x, ob.y) <= ob.radius + FP * 9) p += Math.round(160 * c.hpFrac / FP);
      }
      return p;
    });
    const objUsable = o.objectives.map((ob, i) => centreOpen || !objIsCentre[i]);

    // ---- squad roles -------------------------------------------------------
    const mine = o.units.filter(u => u.alive);
    const mbt = mine.find(u => u.kind === "mbt") || null;
    const missile = mine.find(u => u.kind === "missile") || null;
    const scouts = mine.filter(u => u.kind === "scout");

    // Primary target: weakest visible contact.
    let primary = null;
    for (const c of o.contacts) if (!primary || c.hpFrac < primary.hpFrac) primary = c;

    // Squad target: the heavy contact (real gun, real armour) nearest our centroid.
    // Both MBTs shoot this one first — a focused 2-v-1 trade beats split fire.
    const HEAVY = { mbt: 1, artillery: 1, missile: 1, apc: 1, engineer: 1 };
    let squadTarget = null;
    if (mine.length && o.contacts.length) {
      let cx = 0, cy = 0;
      for (const u of mine) { cx += u.x; cy += u.y; }
      cx /= mine.length; cy /= mine.length;
      let bestS = Infinity;
      for (const c of o.contacts) {
        if (!HEAVY[c.kind]) continue;
        const s = dist(cx, cy, c.x, c.y) / FP + (c.hpFrac / FP) * 12;
        if (s < bestS) { bestS = s; squadTarget = c; }
      }
    }

    // Objective assignment.
    // Scouts: one per flank, cheapest reachable first, skipping points held by heavy pressure.
    const flankIdx = o.objectives.map((ob, i) => i).filter(i => objUsable[i] && !objIsCentre[i]);
    const centreIdx = o.objectives.map((ob, i) => i).find(i => objIsCentre[i] && objUsable[i]);
    const scoutGoal = new Map();
    {
      const taken = new Set();
      const sorted = [...scouts].sort((a, b) => a.id - b.id);
      for (const s of sorted) {
        let best = -1, bestScore = Infinity;
        for (const i of flankIdx) {
          if (taken.has(i)) continue;
          const ob = o.objectives[i];
          if (ob.owner === side && ob.state === "held") continue;
          if (pressure[i] > 130) continue;                    // an MBT sits there: do not feed it a scout
          const fd = fieldAt(objFields[i], s.x, s.y);
          const score = (fd >= 0 ? fd : 999) - ob.weight * 4;
          if (score < bestScore) { bestScore = score; best = i; }
        }
        if (best < 0) { // every flank is held or pressured: take any free one, else the centre when open
          for (const i of flankIdx) {
            const ob = o.objectives[i];
            if (ob.owner === side && ob.state === "held") continue;
            const fd = fieldAt(objFields[i], s.x, s.y);
            if (best < 0 || (fd >= 0 && fd < bestScore)) { bestScore = fd; best = i; }
          }
        }
        if (best >= 0) { scoutGoal.set(s.id, best); taken.add(best); }
        else if (centreIdx !== undefined) scoutGoal.set(s.id, centreIdx);
      }
    }
    // Score-rate balance: if they out-score us, patience loses — the MBTs must push.
    let ourRate = 0, theirRate = 0;
    for (let i = 0; i < o.objectives.length; i++) {
      const ob = o.objectives[i];
      if (ob.owner === side) ourRate += ob.weight;
      else if (ob.owner === (side ^ 1)) {
        let w = ob.weight;
        for (const c of o.contacts) if (c.kind === "apc" && dist(c.x, c.y, ob.x, ob.y) <= ob.radius) w *= 2; // APC holds at double weight
        theirRate += w;
      }
    }
    const mustPush = theirRate > ourRate && tickNow > 1000;

    // MBT: the heaviest point it can hold — enemy-held only when the defence is light,
    // unless the score race is already lost without a push (mustPush).
    let mbtGoal = -1;
    if (mbt) {
      let bestScore = -Infinity;
      for (let i = 0; i < o.objectives.length; i++) {
        if (!objUsable[i]) continue;
        const ob = o.objectives[i];
        if (!mustPush) {
          if (ob.owner === (side ^ 1) && pressure[i] > mbt.hp + 40) continue;  // do not charge a stronger defence
          if (ob.owner === (side ^ 1) && pressure[i] > 50 && !missile) continue; // no solo push on a held point without support
        }
        if (ob.owner === side && ob.state === "held" && pressure[i] === 0) continue;
        const fd = fieldAt(objFields[i], mbt.x, mbt.y);
        let score = ob.weight * 30 - (fd >= 0 ? fd : 120) - pressure[i] * 0.25;
        if (mustPush && ob.owner === (side ^ 1)) score += ob.weight * 40;  // break their scoring point
        if (score > bestScore) { bestScore = score; mbtGoal = i; }
      }
    }

    for (const u of mine) {
      const spec = specs[u.kind];
      const order = { id: u.id };
      let move = null;

      let near = null, nearD = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }

      // dodge artillery
      if (canMove) {
        for (const inc of o.incoming || []) {
          if (dist(u.x, u.y, inc.x, inc.y) < FP * 3.2) {
            const away = angleTo(inc.x, inc.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            move = driveAtPoint(u, spec, u.x + Math.cos(rad) * FP * 5, u.y + Math.sin(rad) * FP * 5, false);
            break;
          }
        }
      }

      const dry = u.ammo === 0;

      if (!move && canMove) {
        if (u.kind === "scout") {
          let foesNear = 0;
          for (const c of o.contacts) if (dist(u.x, u.y, c.x, c.y) < FP * 10) foesNear++;
          const threat = (near && (near.kind === "mbt" || near.kind === "missile" || near.kind === "apc") && nearD < FP * 15) ||
                         (near && near.kind === "scout" && foesNear >= 2 && nearD < FP * 9);
          // Am I standing in a point that is not ours yet? Then stay and finish the capture.
          let capping = false;
          for (const ob of o.objectives) {
            if (ob.owner !== side && dist(u.x, u.y, ob.x, ob.y) <= ob.radius) capping = true;
          }
          // Our MBT is in a fight nearby: join it at gun range instead of running a far flank.
          const fightPt = squadTarget || primary;
          const mbtInFight = mbt && fightPt && dist(mbt.x, mbt.y, fightPt.x, fightPt.y) < FP * 32;
          if (threat) {
            // fall back towards our MBT (or spawn), not into the open
            const anchor = mbt && mbt.id !== u.id ? [mbt.x, mbt.y] : spawnPt;
            move = driveAtPoint(u, spec, anchor[0], anchor[1], false);
          } else if (mbtInFight && !capping && fightPt) {
            const pd = dist(u.x, u.y, fightPt.x, fightPt.y);
            if (pd > FP * 16) move = driveAtPoint(u, spec, fightPt.x, fightPt.y, false);
            else if (pd < FP * 10) move = driveAtPoint(u, spec, fightPt.x, fightPt.y, true);
            else move = { throttle: 0, steer: 0 };
          } else if (scoutGoal.has(u.id)) {
            move = driveDownField(u, spec, objFields[scoutGoal.get(u.id)], 0);
          }
        } else if (u.kind === "mbt") {
          if (dry) {
            move = driveDownField(u, spec, spawnField, 1);
          } else {
            // Fight the squad target, else the nearest heavy, else the weakest contact.
            let foe = null;
            if (squadTarget && dist(u.x, u.y, squadTarget.x, squadTarget.y) < spec.gun.maxRange * 1.3) foe = squadTarget;
            if (!foe) {
              let fd = spec.gun.maxRange * 1.3;
              for (const c of o.contacts) {
                if (!HEAVY[c.kind]) continue;
                const d = dist(u.x, u.y, c.x, c.y);
                if (d < fd) { fd = d; foe = c; }
              }
            }
            if (!foe && primary && dist(u.x, u.y, primary.x, primary.y) < spec.gun.maxRange * 1.25) foe = primary;
            if (foe) {
              const pd = dist(u.x, u.y, foe.x, foe.y);
              const want = spec.gun.maxRange * 0.62;
              if (pd > want + FP * 2) {
                move = driveAtPoint(u, spec, foe.x, foe.y, false);
              } else if (pd < spec.gun.maxRange * 0.45 && HEAVY[foe.kind]) {
                // Point-blank against a heavy: back out only when locally outnumbered;
                // otherwise halt — a steady gun wins the trade.
                let foeHeavies = 0, ourHeavies = 0;
                for (const c of o.contacts) if (HEAVY[c.kind] && dist(u.x, u.y, c.x, c.y) <= spec.gun.maxRange) foeHeavies++;
                for (const f of mine) if (f.kind === "mbt" && dist(u.x, u.y, f.x, f.y) <= FP * 14) ourHeavies++;
                move = foeHeavies > ourHeavies
                  ? driveAtPoint(u, spec, foe.x, foe.y, true)
                  : { throttle: 0, steer: 0 };
              } else {
                move = { throttle: 0, steer: 0 };
              }
            } else if (mbtGoal >= 0) {
              move = driveDownField(u, spec, objFields[mbtGoal], 0);
            }
          }
        } else if (u.kind === "missile") {
          if (dry) {
            move = driveDownField(u, spec, spawnField, 1);
          } else {
            // Flee any gun that gets close — a parked carrier is a free kill even for a scout.
            const danger = near && near.kind !== "drone" && nearD < FP * 11;
            if (danger) {
              move = driveAtPoint(u, spec, spawnPt[0], spawnPt[1], false);
            } else if (primary) {
              // Station on the line from the target through our MBT, ~28 tiles from the target:
              // inside missile range, outside MBT range, with the MBT between us and them.
              const ref = mbt || u;
              const a = angleTo(primary.x, primary.y, ref.x, ref.y);
              const rad = (a / FULL) * 2 * Math.PI;
              const anchor = [primary.x + Math.cos(rad) * FP * 28, primary.y + Math.sin(rad) * FP * 28];
              const ad = dist(u.x, u.y, anchor[0], anchor[1]);
              move = ad > FP * 3 ? driveAtPoint(u, spec, anchor[0], anchor[1], false) : { throttle: 0, steer: 0 };
            } else if (mbt) {
              const ad = dist(u.x, u.y, mbt.x, mbt.y);
              move = ad > FP * 10 ? driveAtPoint(u, spec, mbt.x, mbt.y, false) : { throttle: 0, steer: 0 };
            } else if (o.contacts.length === 0) {
              // Blind (sensor is only 18 tiles): walk towards the fight — the nearest
              // enemy-held or contested point — until our own sensors pick them up.
              let gi = -1, gd = Infinity;
              for (let i = 0; i < o.objectives.length; i++) {
                if (!objUsable[i]) continue;
                const ob = o.objectives[i];
                if (ob.owner === side && ob.state === "held") continue;
                const fd = fieldAt(objFields[i], u.x, u.y);
                if (fd >= 0 && fd < gd) { gd = fd; gi = i; }
              }
              if (gi < 0) gi = mbtGoal;
              if (gi >= 0) move = driveDownField(u, spec, objFields[gi], 2);
            } else if (mbtGoal >= 0) {
              move = driveDownField(u, spec, objFields[mbtGoal], 7);
            }
          }
        }
      }
      if (move) { order.throttle = move.throttle; order.steer = move.steer; }

      // ---- weapons ---------------------------------------------------------
      if (u.kind === "missile") {
        // Sticky lock: changing target restarts the lock count, so keep the current
        // target while it is visible and in range; switch only for a clearly better one.
        const kindValue = { mbt: 4, artillery: 3.5, missile: 3.5, apc: 3, engineer: 2, scout: 1, drone: 0.5 };
        let lock = null, lockScore = -Infinity;
        for (const c of o.contacts) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d < spec.gun.minRange || d > spec.gun.maxRange) continue;
          const s = (kindValue[c.kind] ?? 1) * 2 - c.hpFrac / FP;
          if (c.id === lockId) { lock = c; lockScore = s; }
        }
        for (const c of o.contacts) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d < spec.gun.minRange || d > spec.gun.maxRange) continue;
          const s = (kindValue[c.kind] ?? 1) * 2 - c.hpFrac / FP;
          if (s > lockScore + (lock ? 1.5 : 0)) { lockScore = s; lock = c; }
        }
        if (lock && !dry) {
          lockId = lock.id;
          order.target = lock.id;
          if (u.lockTarget === lock.id && u.lockTicks >= spec.gun.lockTicks && u.reload === 0) order.fire = true;
        } else if (!lock) lockId = 0;
      } else if (spec.gun && spec.gun.mode === "direct" && !dry) {
        let prey = null;
        if (squadTarget && dist(u.x, u.y, squadTarget.x, squadTarget.y) <= spec.gun.maxRange) prey = squadTarget;
        else if (primary && dist(u.x, u.y, primary.x, primary.y) <= spec.gun.maxRange) prey = primary;
        else if (near && nearD <= spec.gun.maxRange) prey = near;
        if (prey && !(prey.kind === "drone" && spec.gun.antiAir === false)) {
          const mem = memory.get(prey.id);
          const d = dist(u.x, u.y, prey.x, prey.y);
          let tx = prey.x, ty = prey.y;
          if (mem && spec.gun.shellSpeed) {
            const flight = d / spec.gun.shellSpeed;
            tx += Math.round(mem.vx * flight);
            ty += Math.round(mem.vy * flight);
          }
          order.aimAt = [tx, ty];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, tx, ty))) <= spec.gun.aimTolerance;
          const steady = Math.abs(u.speed) < spec.maxSpeed * 0.35 || d < spec.gun.maxRange * 0.45;
          if (u.reload === 0 && aimed && steady && !laneBlocked(u.x, u.y, tx, ty, u.id, o.units)) {
            order.fire = true;
          }
        }
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
