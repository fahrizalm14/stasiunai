// Pure lane layout for the Git Graph tab. No DOM access, so it can be unit tested.
// Coordinates are lane indexes (x) and row fractions (y: 0 = top edge, 0.5 = node, 1 = bottom edge).

/**
 * @typedef {{ from: [number, number], to: [number, number], lane: number }} GraphSegment
 * @typedef {{ commit: any, col: number, through: GraphSegment[], curves: GraphSegment[] }} GraphRow
 * @typedef {{ rows: GraphRow[], maxCols: number }} GraphLayout
 */

/**
 * Assign each commit a lane and list the line pieces that touch its row.
 * `through` are straight lines that continue past the row; `curves` are the links into or out of the node.
 * @param {any[]} commits Newest first, as produced by `git log --topo-order`.
 * @returns {GraphLayout}
 */
export function layoutGraph(commits) {
  /** @type {(string|null)[]} */
  let lanes = [];
  let maxCols = 1;
  /** @type {GraphRow[]} */
  const rows = [];

  for (const commit of commits) {
    const before = lanes.slice();
    let col = before.indexOf(commit.hash);
    const startedHere = col !== -1;
    if (!startedHere) {
      col = before.indexOf(null);
      if (col === -1) col = before.length;
      before[col] = null;
    }

    // Other lanes that were waiting for this commit (branches merging into it) end here.
    const converge = [];
    before.forEach((h, j) => { if (j !== col && h === commit.hash) converge.push(j); });

    const after = before.slice();
    after[col] = null;
    converge.forEach((j) => { after[j] = null; });

    /** @type {GraphSegment[]} */
    const through = [];
    /** @type {GraphSegment[]} */
    const curves = [];

    before.forEach((h, j) => {
      if (h === null || j === col || converge.includes(j)) return;
      if (after[j] === h) through.push({ from: [j, 0], to: [j, 1], lane: j });
    });
    converge.forEach((j) => curves.push({ from: [j, 0], to: [col, 0.5], lane: j }));
    if (startedHere) through.push({ from: [col, 0], to: [col, 0.5], lane: col });

    const parents = commit.parents || [];
    if (parents.length > 0) {
      const first = parents[0];
      const existing = after.findIndex((h, j) => h === first && j !== col);
      if (existing === -1) {
        after[col] = first;
        through.push({ from: [col, 0.5], to: [col, 1], lane: col });
      } else {
        curves.push({ from: [col, 0.5], to: [existing, 1], lane: existing });
      }
      for (let i = 1; i < parents.length; i++) {
        const parent = parents[i];
        let target = after.findIndex((h, j) => h === parent && j !== col);
        if (target === -1) {
          target = after.findIndex((h, j) => h === null && j !== col);
          if (target === -1) target = after.length;
          after[target] = parent;
        }
        curves.push({ from: [col, 0.5], to: [target, 1], lane: target });
      }
    }

    lanes = after;
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    maxCols = Math.max(maxCols, before.length, after.length, col + 1);
    rows.push({ commit, col, through, curves });
  }
  return { rows, maxCols };
}
