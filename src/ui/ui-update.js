/** Run an independent UI update without interrupting the other views or the caller. */
export function runUiUpdate(label, update) {
  try { update(); }
  catch { console.error(`Gagal memperbarui UI: ${label}`); }
}
