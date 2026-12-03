// netlify/functions/stt-export.js
// Skilar öllum færslum úr talgreiningartilrauninni (stt_pilot). Aðeins fyrir kennara.
// Inntak: { group? } – ef hópur er gefinn koma aðeins færslur úr honum.
const { db, handler, requireTeacher } = require('./_shared/firebase');

exports.handler = handler(async (event, body) => {
  await requireTeacher(event);

  let query = db.collection('stt_pilot');
  if (body.group) query = query.where('group', '==', String(body.group));
  const snap = await query.get();

  const records = snap.docs.map(d => {
    const r = d.data();
    const ts = r.created_at && r.created_at.toDate ? r.created_at.toDate().toISOString() : null;
    return { id: d.id, ...r, created_at: ts };
  });
  records.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

  return { records, fetchedAt: new Date().toISOString() };
});
