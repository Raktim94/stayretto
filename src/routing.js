// Master-bill routing for group guests (#18): which departments go to the group's master folio and which stay with the guest.
// A leaf module (database access only) so billing can use it without an import cycle.
/** If a charge on this folio belongs on the group's master bill, say where. Returns { folio_id, guest } or null (the charge stays where it is). */
export function routeFolio(db, folioId, dept) {
  const f = db.prepare("SELECT reservation_id FROM folios WHERE id = ?").get(folioId);
  if (!f?.reservation_id) return null; // the master folio itself, or a folio with no stay
  const r = db.prepare("SELECT r.group_id, g.name guest FROM reservations r JOIN guests g ON g.id = r.guest_id WHERE r.id = ?").get(f.reservation_id);
  if (!r?.group_id) return null;
  const rule = db.prepare("SELECT to_master FROM group_routes WHERE group_id = ? AND dept = ?").get(r.group_id, dept);
  if (!rule?.to_master) return null;
  const master = db.prepare("SELECT f.id FROM room_groups g JOIN folios f ON f.id = g.master_folio_id WHERE g.id = ? AND g.status != 'cancelled' AND f.status = 'open'").get(r.group_id);
  return master ? { folio_id: master.id, guest: r.guest } : null; // a closed master bill never swallows new charges
}
