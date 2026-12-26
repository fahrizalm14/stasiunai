/** Run an independent UI update without interrupting the other views or the caller. */
export function runUiUpdate(label: string, update: () => void) {
  try { update(); }
  catch { console.error(`Gagal memperbarui UI: ${label}`); }
}
