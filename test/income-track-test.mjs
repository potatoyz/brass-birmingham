// Income-track coordinates vs the rules engine, loan drop, same-well offsets,
// and explainBuild agreeing with getValidBuildTargets.
//   node test/income-track-test.mjs
import { createRequire } from 'module';
import { incomeSpaceUV, incomeStackedUV, incomeStackOffset, loanIncomePreview, INCOME_TRACK_PX, BOARD_PX } from '../three-src/incomeTrack.js';

const require = createRequire(import.meta.url);
const E = require('../server/engine.js');
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const ctx = vm.createContext({ console, Math, JSON, Date });
vm.runInContext(
    fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../js/gameData.js'), 'utf8') +
    ';this.incomeLevelFromSpace=incomeLevelFromSpace;this.incomeHighestSpaceOfLevel=incomeHighestSpaceOfLevel;' +
    'this.LOAN_AMOUNT=LOAN_AMOUNT;this.LOAN_INCOME_PENALTY=LOAN_INCOME_PENALTY;this.MIN_INCOME=MIN_INCOME;' +
    'this.INITIAL_INCOME_SPACE=INITIAL_INCOME_SPACE;',
    ctx
);
const fns = {
    incomeLevelFromSpace: ctx.incomeLevelFromSpace,
    incomeHighestSpaceOfLevel: ctx.incomeHighestSpaceOfLevel,
    LOAN_AMOUNT: ctx.LOAN_AMOUNT,
    LOAN_INCOME_PENALTY: ctx.LOAN_INCOME_PENALTY,
    MIN_INCOME: ctx.MIN_INCOME,
};

let fails = 0, checks = 0;
const ok = (c, what, info = '') => {
    checks++;
    if (!c) { fails++; console.log('FAIL', what, info); }
};

ok(INCOME_TRACK_PX.length === 100, '100 printed wells');
ok(BOARD_PX === 2048, 'coordinates are on the 2048 board art');
ok(new Set(INCOME_TRACK_PX.map(p => p.join(','))).size === 100, 'all well centres unique');

// Group sizes must match incomeLevelFromSpace (the printed gold numbers).
const groups = [];
for (let s = 0; s < 100; ) {
    const lv = fns.incomeLevelFromSpace(s);
    let j = s;
    while (j < 100 && fns.incomeLevelFromSpace(j) === lv) j++;
    groups.push([lv, j - s]);
    s = j;
}
const expected = [];
for (let lv = -10; lv <= 0; lv++) expected.push([lv, 1]);
for (let lv = 1; lv <= 10; lv++) expected.push([lv, 2]);
for (let lv = 11; lv <= 20; lv++) expected.push([lv, 3]);
for (let lv = 21; lv <= 29; lv++) expected.push([lv, 4]);
expected.push([30, 3]);
ok(JSON.stringify(groups) === JSON.stringify(expected), 'incomeLevelFromSpace group sizes match the printed track', JSON.stringify(groups));
ok(fns.incomeLevelFromSpace(10) === 0 && ctx.INITIAL_INCOME_SPACE === 10, 'start is well 10, income £0');
ok(fns.incomeLevelFromSpace(0) === -10 && fns.incomeLevelFromSpace(99) === 30, 'ends are −10 and 30');

// Consecutive wells stay close along the rim (corner ornaments are a larger gap).
for (let s = 0; s < 99; s++) {
    const a = INCOME_TRACK_PX[s], b = INCOME_TRACK_PX[s + 1];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    ok(d < 220, `well ${s} adjacent to ${s + 1}`, `d=${d.toFixed(1)}px`);
}

// Stack offsets: several players on the same well do not share one point.
{
    const seen = new Set();
    for (let i = 0; i < 4; i++) {
        const uv = incomeStackedUV(10, i, 4).map(n => n.toFixed(5)).join(',');
        ok(!seen.has(uv), `stack offset ${i} unique on well 10`);
        seen.add(uv);
        const o = incomeStackOffset(10, i, 4);
        ok(Math.hypot(o[0], o[1]) > 0, `stack offset ${i} is non-zero`);
    }
}

// Loan: engine drops 3 LEVELS (not official 3 spaces). Preview must match the engine.
const cases = [10, 16, 30, 45, 72, 90];
for (const space of cases) {
    const s = E.newGame(['甲', '乙'], [false, false]);
    s.players[0].incomeSpace = space;
    s.players[0].hand = [{ type: 'wild_location' }, { type: 'wild_location' }];
    const before = s.players[0].incomeSpace;
    const beforeLv = s.getIncomeLevel(0);
    const prev = loanIncomePreview(before, fns);
    const L = new E.GameLogic(s);
    const can = s.canTakeLoan(0);
    if (beforeLv - fns.LOAN_INCOME_PENALTY < fns.MIN_INCOME) {
        ok(!can, `loan blocked at space ${space} (level ${beforeLv})`);
        continue;
    }
    ok(can, `loan allowed at space ${space}`);
    const r = L.executeLoan(0, 0);
    ok(r.success, `executeLoan at space ${space}`, r.message);
    ok(s.players[0].incomeSpace === prev.toSpace, `preview toSpace matches engine at ${space}`, `${s.players[0].incomeSpace} vs ${prev.toSpace}`);
    ok(s.getIncomeLevel(0) === prev.toLevel, `preview toLevel matches engine at ${space}`);
    ok(s.players[0].incomeSpace === fns.incomeHighestSpaceOfLevel(beforeLv - 3), `marker lands on highest well of level ${beforeLv - 3}`);
    // Money is unchanged in the rule numbers: +£30
    // (newGame money is 17)
    ok(s.players[0].money === 17 + fns.LOAN_AMOUNT, `+£${fns.LOAN_AMOUNT} at space ${space}`, s.players[0].money);
}

// From space 10 (level 0) a loan moves exactly 3 wells, income 0 → −3.
{
    const s = E.newGame(['甲', '乙'], [false, false]);
    ok(s.players[0].incomeSpace === 10, 'new game starts on well 10');
    const prev = loanIncomePreview(10, fns);
    new E.GameLogic(s).executeLoan(0, 0);
    ok(s.players[0].incomeSpace === 7 && prev.spaces === 3 && prev.toLevel === -3, 'loan from well 10: back 3 wells, income 0→−3', JSON.stringify({ space: s.players[0].incomeSpace, prev }));
}

// explainBuild agrees with getValidBuildTargets (same engine, no state change).
{
    const s = E.newGame(['甲', '乙'], [false, false]);
    const L = new E.GameLogic(s);
    const legal = L.getValidBuildTargets(0);
    ok(legal.length > 0, 'new game has legal builds for player 0');
    const snap = JSON.stringify({ money: s.players[0].money, tiles: s.boardIndustries, farms: s.breweryFarmTiles });
    for (const t of legal) {
        const e = L.explainBuild(0, t.cityId, t.slotIndex, t.industryType, null);
        ok(e.ok, `explainBuild ok for ${t.cityId}_${t.slotIndex} ${t.industryType}`, (e.reasons || []).join(';'));
    }
    const after = JSON.stringify({ money: s.players[0].money, tiles: s.boardIndustries, farms: s.breweryFarmTiles });
    ok(snap === after, 'explainBuild does not mutate board or money');
    // A clearly illegal probe still returns reasons, not a throw.
    const bad = L.explainBuild(0, 'birmingham', 0, 'pottery', 0);
    ok(!bad.ok && bad.reasons.length, 'illegal build has reasons', JSON.stringify(bad));
}

console.log(`${checks - fails}/${checks} passed`);
process.exit(fails ? 1 : 0);
