// Income / progress track centres on assets/board.jpg (2048×2048).
// Measured from the printed wells and checked against gameData.js:
//   spaces  0–10  → income −10..0  (1 well per level)
//   spaces 11–30  → income   1..10 (2 wells per level)
//   spaces 31–60  → income  11..20 (3 wells per level)
//   spaces 61–96  → income  21..29 (4 wells per level)
//   spaces 97–99  → income  30
// Path is clockwise: left edge bottom→top (0–24), top LTR (25–48),
// right top→bottom (49–72), bottom RTL (73–99). Space 10 is the
// starting well (income £0). Do not guess these numbers.
export const BOARD_PX = 2048;
export const INCOME_TRACK_PX = [
    [43, 1903], [42, 1829], [43, 1756], [41, 1684],  // 0–3
    [43, 1609], [41, 1535], [43, 1462], [42, 1388],  // 4–7
    [43, 1315], [42, 1241], [43, 1165], [42, 1081],  // 8–11
    [42, 1021], [42, 935], [42, 875], [42, 787],  // 12–15
    [42, 727], [42, 642], [42, 583], [42, 495],  // 16–19
    [42, 436], [43, 349], [42, 290], [42, 202],  // 20–23
    [42, 143], [133, 34], [191, 34], [277, 35],  // 24–27
    [337, 35], [423, 34], [485, 34], [594, 35],  // 28–31
    [653, 35], [712, 35], [832, 35], [891, 35],  // 32–35
    [950, 35], [1067, 34], [1128, 34], [1187, 34],  // 36–39
    [1306, 34], [1365, 35], [1424, 35], [1549, 34],  // 40–43
    [1609, 34], [1668, 34], [1783, 33], [1842, 34],  // 44–47
    [1904, 34], [2003, 167], [2002, 228], [2002, 287],  // 48–51
    [2003, 406], [2004, 464], [2004, 524], [2003, 643],  // 52–55
    [2003, 704], [2003, 762], [2004, 881], [2003, 942],  // 56–59
    [2003, 1003], [2004, 1119], [2003, 1179], [2003, 1238],  // 60–63
    [2004, 1297], [2004, 1413], [2004, 1472], [2004, 1528],  // 64–67
    [2003, 1588], [2003, 1704], [2003, 1762], [2002, 1822],  // 68–71
    [2002, 1880], [1907, 2012], [1848, 2012], [1790, 2012],  // 72–75
    [1731, 2012], [1630, 2011], [1572, 2011], [1514, 2011],  // 76–79
    [1454, 2012], [1354, 2012], [1294, 2011], [1237, 2011],  // 80–83
    [1178, 2011], [1081, 2011], [1022, 2011], [965, 2011],  // 84–87
    [906, 2012], [807, 2012], [746, 2012], [690, 2012],  // 88–91
    [630, 2012], [526, 2011], [467, 2011], [409, 2011],  // 92–95
    [350, 2012], [252, 2013], [193, 2012], [135, 2012],  // 96–99
];

const clampSpace = s => Math.max(0, Math.min(INCOME_TRACK_PX.length - 1, s | 0));

export function incomeSpaceUV(space) {
    const p = INCOME_TRACK_PX[clampSpace(space)];
    return [p[0] / BOARD_PX, p[1] / BOARD_PX];
}

// Unit tangent along the track (towards higher-numbered spaces).
export function incomeSpaceTangent(space) {
    const i = clampSpace(space);
    const a = INCOME_TRACK_PX[i === 0 ? 0 : i - 1];
    const b = INCOME_TRACK_PX[i === 99 ? 99 : i + 1];
    let dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
}

// Unit inward normal (towards the printed map, away from the rim).
export function incomeSpaceInward(space) {
    const i = clampSpace(space);
    if (i <= 24) return [1, 0];
    if (i <= 48) return [0, 1];
    if (i <= 72) return [-1, 0];
    return [0, -1];
}

// UV offset so several markers on the same well sit in a short row
// along the track instead of stacking on one point.
export function incomeStackOffset(space, index, count) {
    if (count <= 1) return [0, 0];
    const [tx, ty] = incomeSpaceTangent(space);
    const [nx, ny] = incomeSpaceInward(space);
    const mid = (count - 1) / 2;
    const along = (index - mid) * (0.0075); // ~15 px at 2048
    const inw = count > 3 ? 0.002 : 0;
    return [(tx * along + nx * inw) , (ty * along + ny * inw)];
}

export function incomeStackedUV(space, index, count) {
    const [u, v] = incomeSpaceUV(space);
    const [du, dv] = incomeStackOffset(space, index, count);
    return [u + du, v + dv];
}

// Loan cost as the rules engine applies it today: drop 3 income
// LEVELS, then place the marker on the highest well of the new
// level (see GameState.applyLoanIncomeDrop). The official board
// game moves 3 SPACES, which can drop only £1–£3; this helper
// reports whatever the engine will actually do, including how
// many wells the token will move and the £ change.
export function loanIncomePreview(space, fns) {
    const fromSpace = clampSpace(space);
    const fromLevel = fns.incomeLevelFromSpace(fromSpace);
    const toLevel = Math.max(fns.MIN_INCOME, fromLevel - fns.LOAN_INCOME_PENALTY);
    const toSpace = fns.incomeHighestSpaceOfLevel(toLevel);
    return {
        fromSpace, toSpace,
        spaces: fromSpace - toSpace,
        fromLevel, toLevel,
        amount: fns.LOAN_AMOUNT,
    };
}

