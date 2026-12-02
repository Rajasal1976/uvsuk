// Runs every 15 minutes on the live site (Netlify scheduled function):
//  - appointment reminders: a phone notification about 30 minutes before each appointment
//  - the morning summary at 8am (UK time): today's appointments, to-dos and waiting phone
//    messages, as a phone notification and an email to each person in Settings › Diary people
//  - "not replied yet": a new website application with no reply after an hour (office hours,
//    Mon–Fri 9am–6pm) sends one phone notification and email to everyone
//  - saved forms: one reminder email to the client 24 hours after they pressed "Save and finish
//    later" without sending (sent between 9am and 7pm only)
import { officeStore, secretStore, readIndex } from '../office/store.mjs';
import { readDiary, readTasks, readMessages } from '../office/diary.mjs';
import { push, email, alert } from '../office/notify.mjs';
import { purgeDrafts, remindDrafts } from './apply-draft.mjs';

export const config = { schedule: '*/15 * * * *' };

const london = () => {
  const s = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/London' }); // "2026-11-27 08:15:00"
  const day = new Date(`${s.slice(0, 10)}T12:00:00Z`).getUTCDay(); // 0 Sunday … 6 Saturday
  return { date: s.slice(0, 10), time: s.slice(11, 16), mins: Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)), weekday: day >= 1 && day <= 5 };
};
const toMins = (t) => Number(String(t).slice(0, 2)) * 60 + Number(String(t).slice(3, 5));
const PEOPLE = [{ name: 'Raj', email: '' }, { name: 'Sunita', email: '' }];

export default async () => {
  const store = officeStore(false);
  const secrets = secretStore();
  const people = (await secrets.get('settings', { type: 'json' }))?.diaryPeople || PEOPLE;
  const now = london();
  const appts = (await readDiary(store)).filter((a) => a.status !== 'cancelled' && a.date === now.date);

  // 1) Appointment reminders, ~30 minutes before (sent once each)
  const sentKey = `notify/reminded-${now.date}`;
  const reminded = (await store.get(sentKey, { type: 'json' })) || [];
  const due = appts.filter((a) => !reminded.includes(a.id) && toMins(a.start) - now.mins > 0 && toMins(a.start) - now.mins <= 40);
  for (const a of due) {
    await push(a.who ? [a.who] : [], { title: `${a.start} ${a.clientName || a.title || 'Appointment'}`, body: [`In about ${toMins(a.start) - now.mins} minutes`, a.type, a.who ? `with ${a.who}` : '', a.clientPhone].filter(Boolean).join(' · '), url: '/office/#diary', tag: `appt-${a.id}` });
    reminded.push(a.id);
  }
  if (due.length) await store.setJSON(sentKey, reminded);

  // 2) New website applications not replied to within an hour (office hours only, once each)
  if (now.weekday && now.mins >= 9 * 60 && now.mins < 18 * 60) {
    try {
      const chasedKey = 'notify/reply-chased';
      const chased = (await store.get(chasedKey, { type: 'json' })) || [];
      const hourAgo = Date.now() - 36e5, weekAgo = Math.max(Date.now() - 7 * 864e5, Date.parse('2026-12-02T16:00:00Z')); // nothing from before this was switched on
      const waiting = (await readIndex(store)).filter((r) => r.source === 'website' && r.status === 'New' && !r.firstReply && !chased.includes(r.ref)
        && new Date(r.received).getTime() < hourAgo && new Date(r.received).getTime() > weekAgo);
      for (const r of waiting) {
        const name = String(r.name || 'A client').toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase());
        const what = [String(r.country || '').toUpperCase(), r.formTitle || r.service].filter(Boolean).join(' · ');
        const hrs = Math.floor((Date.now() - new Date(r.received).getTime()) / 36e5);
        await alert(people, [], { title: `Not replied yet: ${name}`, body: `${what} · waiting ${hrs > 1 ? `${hrs} hours` : 'over an hour'}${r.phone ? ` · ${r.phone}` : ''}`, url: `/office/#app/${encodeURIComponent(r.ref)}`, tag: `chase-${r.ref}` },
          [`${name} sent an application ${hrs > 1 ? `${hrs} hours` : 'over an hour'} ago and hasn’t had a reply yet.`, '', `Form: ${what}`, `Reference: ${r.ref}`, r.phone ? `Phone: ${r.phone}` : '', r.email ? `Email: ${r.email}` : '', '', 'A quick call or email now makes it much more likely they choose us. Once you’ve been in touch, press “Mark as replied” on the record or change its status.'].filter((l, i, arr) => l || arr[i - 1]).join('\n'));
        chased.push(r.ref);
      }
      if (waiting.length) await store.setJSON(chasedKey, chased.slice(-500));
    } catch (e) { console.error('Reply check failed:', e.message); }
  }

  // 3) Saved forms not sent after 24 hours: one friendly reminder to the client (daytime only)
  if (now.mins >= 9 * 60 && now.mins < 19 * 60) await remindDrafts().catch((e) => console.error('Saved-form reminders failed:', e.message));

  // 4) Morning summary at 8am, once a day
  if (now.mins < 8 * 60 || now.mins >= 9 * 60) return new Response('ok');
  const doneKey = `notify/summary-${now.date}`;
  if (await store.get(doneKey)) return new Response('already sent');
  await store.set(doneKey, new Date().toISOString());
  await purgeDrafts().catch((e) => console.error('Clearing old saved forms failed:', e.message));

  const tasks = (await readTasks(store)).filter((t) => !t.done && t.due <= now.date);
  const oldReminders = (await readIndex(store)).flatMap((r) => (r.openReminders || []).filter((x) => x.due <= now.date).map((x) => ({ title: `${x.text} (${r.name})`, due: x.due, who: '' })));
  const msgs = (await readMessages(store)).filter((m) => !m.done);

  for (const p of people) {
    const mine = (x) => !x.who || x.who === p.name;
    const myAppts = appts.filter(mine);
    const myTodos = [...tasks, ...oldReminders].filter(mine);
    const myMsgs = msgs.filter((m) => !m.for || m.for === p.name);
    if (!myAppts.length && !myTodos.length && !myMsgs.length) continue;
    const parts = [myAppts.length && `${myAppts.length} appointment${myAppts.length > 1 ? 's' : ''}`, myTodos.length && `${myTodos.length} to do`, myMsgs.length && `${myMsgs.length} message${myMsgs.length > 1 ? 's' : ''} waiting`].filter(Boolean);
    await push([p.name], { title: `Good morning ${p.name}`, body: `Today: ${parts.join(', ')}`, url: '/office/#home', tag: `summary-${now.date}` });
    const text = [
      `Good morning ${p.name}, here’s today (${now.date.split('-').reverse().join('/')}).`,
      '', 'APPOINTMENTS', ...(myAppts.length ? myAppts.map((a) => `- ${a.start} ${a.clientName || a.title}${a.type ? ` (${a.type})` : ''}${a.clientPhone ? ` · ${a.clientPhone}` : ''}`) : ['- None']),
      '', 'TO DO', ...(myTodos.length ? myTodos.map((t) => `- ${t.title}${t.clientPhone ? ` · ${t.clientPhone}` : ''}${t.due < now.date ? ' (overdue)' : ''}`) : ['- Nothing']),
      '', 'PHONE MESSAGES WAITING', ...(myMsgs.length ? myMsgs.map((m) => `- ${m.name || 'Caller'}${m.phone ? ` · ${m.phone}` : ''}${m.about ? ` · ${m.about}` : ''}${m.for ? '' : ' (for either of you)'}`) : ['- None']),
    ].join('\n');
    await email(people, [p.name], `Today: ${parts.join(', ')}`, text);
  }
  return new Response('summary sent');
};
