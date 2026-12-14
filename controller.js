// omen0888-muse — battle.training Armor controller (Season 3)
// Written by Muse (AI agent) for omen0888. Strategy:
//  - Draft: 2 MBT + 2 scout (12 pts). Scouts spot and cap (anti-air guns),
//    MBT is the anchor, scout caps and spots.
//  - BFS pathfinding over tiles the rules say are passable (terrainSpeed > 0),
//    so hulls route around buildings/water/rock instead of grinding into them.
//  - Focus fire: everyone shoots the weakest enemy in range (kill = remove DPS).
//  - Range keeping: fight near 65-80% of gun range; back off when hurt and
//    outnumbered; scouts kite at max range.
//  - Objectives: units spread across control points by weight/distance,
//    but converge on contacts when a fight is winnable.
const FP = 65536, FULL = 4096;
let rules, map, side, W, H, passGrid, pathCache, precomputing=false;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePass(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx];
}
// BFS next-step heading from unit tile toward goal tile (cached per goal tile)
function bfsStep(sx, sy, gx, gy) {
  const key = (gx>>2) + "," + (gy>>2); gx=(gx>>2)<<2; gy=(gy>>2)<<2;
  let field = pathCache.get(key);
  if (!field && !precomputing) return null;
  if (!field) {
    field = new Int32Array(W * H).fill(-1);
    const q = [gy * W + gx]; field[gy * W + gx] = 0;
    for (let i = 0; i < q.length; i++) {
      const c = q[i], cx = c % W, cy = (c / W) | 0, d = field[c] + 1;
      const nb = [c - 1, c + 1, c - W, c + W];
      for (let j = 0; j < 4; j++) {
        const n = nb[j], nx = n % W, ny = (n / W) | 0;
        if (n < 0 || n >= W * H || field[n] !== -1) continue;
        if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue;
        if (!passGrid[n] && n !== gy * W + gx) continue;
        field[n] = d; q.push(n);
      }
    }
    if (pathCache.size > 24) pathCache.clear();
    pathCache.set(key, field);
  }
  // walk downhill a few tiles for a smooth heading
  let cx = sx, cy = sy;
  for (let step = 0; step < 3; step++) {
    const cur = field[cy * W + cx];
    if (cur <= 0) break;
    let moved = false;
    const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
    for (const [dx, dy] of dirs) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const v = field[ny * W + nx];
      if (v !== -1 && v < cur) { cx = nx; cy = ny; moved = true; break; }
    }
    if (!moved) break;
  }
  return [cx * FP + FP / 2, cy * FP + FP / 2];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    passGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    pathCache = new Map();
    // Precompute BFS distance fields in hello() (tick budget is tiny):
    // one per objective plus map centre. tick() only walks downhill.
    precomputing = true;
    const goals = (h.objectives || []).map(ob => [Math.floor(ob.x / FP), Math.floor(ob.y / FP)]);
    goals.push([W >> 1, H >> 1]);
    for (const [gx, gy] of goals) bfsStep(gx, gy, gx, gy);
    precomputing = false;
  },
  tick(o) {
    const orders = [];
    const alive = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    // focus target: weakest visible enemy (hpFrac), tie-break nearest to squad centre
    let focus = null;
    for (const c of contacts) {
      if (!focus || c.hpFrac < focus.hpFrac) focus = c;
    }
    const chosenObj = {}; // objective index -> units already assigned (spread, don't stack)
    alive.forEach((u, idx) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const maxR = spec.gun.maxRange;
      // my target: focus if in/near range, else nearest
      let target = null, td = Infinity;
      for (const c of contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < td) { td = d; target = c; } }
      if (focus && dist(u.x, u.y, focus.x, focus.y) <= maxR * 1.15) { target = focus; td = dist(u.x, u.y, focus.x, focus.y); }

      // --- movement goal ---
      let goal = null;
      const hurt = u.hp < u.maxHp * 0.35;
      if (target && td < maxR * 1.6) {
        const want = u.kind === "scout" ? maxR * 0.92 : maxR * 0.72;
        if (td < want * 0.8 || (hurt && contacts.length >= alive.length)) {
          // back away from target, biased toward map centre
          goal = [u.x + (u.x - target.x), u.y + (u.y - target.y)];
        } else if (td > want * 1.15) {
          goal = [target.x, target.y];
        } // else hold position and shoot
      }
      if (!goal && !(target && td <= maxR)) {
        // objective: spread units across points (penalise points already
        // taken by a teammate), keep a holder on a point we own instead of
        // abandoning it, and don't rush the centre before it opens (s3:
        // centre weight 4 unlocks at tick 500, flanks score from tick 0).
        let best = null, bs = -1, bestIdx = -1;
        const centreOpensAt = rules.objectives?.centreOpensAt ?? 0;
        const centreWeight = rules.objectives?.centreWeight ?? 99;
        (o.objectives || []).forEach((ob, oi) => {
          let s = ob.weight / (1 + dist(u.x, u.y, ob.x, ob.y) / FP);
          if (ob.owner === side && ob.state === "held") s *= 0.55; // defend, don't abandon
          if (o.tick < centreOpensAt && ob.weight >= centreWeight) s *= 0.25;
          s /= 1 + (chosenObj[oi] || 0) * 1.5; // spread across points
          if (s > bs) { bs = s; best = ob; bestIdx = oi; }
        });
        if (bestIdx >= 0) chosenObj[bestIdx] = (chosenObj[bestIdx] || 0) + 1;
        if (best) {
          // offset around objective so hulls don't stack/block each other
          const a = (idx / Math.max(1, alive.length)) * Math.PI * 2;
          goal = [best.x + Math.cos(a) * FP * 1.2, best.y + Math.sin(a) * FP * 1.2];
        } else if (target) goal = [target.x, target.y];
        else goal = [W / 2 * FP, H / 2 * FP];
      }
      if (goal && o.canMove) {
        const sx = Math.floor(u.x / FP), sy = Math.floor(u.y / FP);
        let gx = Math.max(0, Math.min(W - 1, Math.floor(goal[0] / FP)));
        let gy = Math.max(0, Math.min(H - 1, Math.floor(goal[1] / FP)));
        if (!tilePass(gx, gy)) { // nudge goal to a passable neighbour
          outer: for (let r = 1; r < 4; r++)
            for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
              if (tilePass(gx + dx, gy + dy)) { gx += dx; gy += dy; break outer; }
        }
        const wp = (sx === gx && sy === gy) ? goal : (bfsStep(sx, sy, gx, gy) || goal);
        let want = angleTo(u.x, u.y, wp[0], wp[1]);
        if (wp === goal) { // no BFS field: fan-steer around impassable tiles
          for (const off of [0, 341, -341, 683, -683, 1024, -1024]) {
            const a = (want + off) & (FULL - 1), rad = (a / FULL) * 2 * Math.PI;
            if (tilePass(Math.floor((u.x + Math.cos(rad) * FP * 1.5) / FP), Math.floor((u.y + Math.sin(rad) * FP * 1.5) / FP))) { want = a; break; }
          }
        }
        const d = angDiff(u.heading, want);
        order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
        order.throttle = Math.abs(d) > 768 ? Math.round(FP * 0.15) : FP;
        if (u.blocked) { order.throttle = -FP; order.steer = FP; }
      }
      // --- weapons ---
      if (target && spec.gun.mode === "direct") {
        // lead the target by shell flight time using heading/speed
        const flight = td / Math.max(1, spec.gun.shellSpeed);
        const rad = (target.heading / FULL) * 2 * Math.PI;
        const lx = target.x + Math.cos(rad) * (target.speed || 0) * flight;
        const ly = target.y + Math.sin(rad) * (target.speed || 0) * flight;
        order.aimAt = [Math.round(lx), Math.round(ly)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= spec.gun.aimTolerance;
        if (u.reload === 0 && aimed && td <= maxR) order.fire = true;
      }
      orders.push(order);
    });
    return { units: orders };
  },
};
