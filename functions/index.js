/**
 * Refrigeration Tracker — guaranteed daily report generation.
 *
 * Two scheduled functions, one per timezone group, each firing at 11:59 PM
 * local time for the sites in that group. This runs server-side on Firebase's
 * infrastructure, so it fires every day whether or not anyone has the app open —
 * unlike the client-side fallback in index.html, which only catches it if a
 * browser tab happens to be open around that time.
 *
 * IMPORTANT (fixed): "checked" and "compliant" are determined by scanning each
 * unit's actual history log for entries dated on the target day — NOT by a
 * rolling 12-hour staleness window. A unit checked at 9 AM is already >12 hours
 * old by 11:59 PM, so the old staleness-based approach wrongly counted normal
 * morning checks as "not checked." This version looks at each unit's history
 * for that specific calendar day instead, matching the client-side fix.
 *
 * DEPLOYMENT NOTE: scheduled functions require the Blaze (pay-as-you-go) plan.
 */

const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");
admin.initializeApp();
const db = admin.database();

// Map each site to its real-world local timezone (IANA name).
const SITE_TIMEZONES = {
  eastern: { tz: "America/New_York", sites: ["parf", "krf", "garf"] },
  central: { tz: "America/Chicago", sites: ["srf"] },
};

function localDateKeyInTz(date, tz) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  const d = parts.find((p) => p.type === "day").value;
  return `${y}-${m}-${d}`;
}

function isMarkedOffForDate(u, dateKey, tz) {
  if (!u.markedOffAt) return false;
  return localDateKeyInTz(new Date(u.markedOffAt), tz) === dateKey;
}
function uid() {
  return "u_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

// Builds the same "checked / flagged / compliant" breakdown as the client,
// but scoped to a specific calendar day using each unit's history — not the
// unit's live current-state fields (which only reflect the most recent check,
// whenever that was).
function buildSnapshotForDate(units, dateKey, tz) {
  const flagged = [];
  const notChecked = [];

  units.forEach((u) => {
    const checksThatDay = (u.history || []).filter((h) => {
      if (h.entryType && h.entryType !== "check") return false;
      return localDateKeyInTz(new Date(h.at), tz) === dateKey;
    });

    if (checksThatDay.length === 0) {
      if (!isMarkedOffForDate(u, dateKey, tz)) {
        notChecked.push({
          name: u.name,
          location: u.location || "",
          assignedTo:
            u.assignedUserNames && u.assignedUserNames.length
              ? u.assignedUserNames.join(", ")
              : "Unassigned",
        });
      }
      return;
    }

    // Use the last check of that day to judge compliance for that day.
    const last = checksThatDay.slice().sort((a, b) => new Date(a.at) - new Date(b.at)).slice(-1)[0];
    const bad = last.fans === false || last.compressor === false || last.temp < u.tmin || last.temp > u.tmax;
    if (bad) {
      const reasons = [];
      if (last.fans === false) reasons.push("fans down");
      if (last.compressor === false) reasons.push("compressor down");
      if (last.temp < u.tmin || last.temp > u.tmax) reasons.push(`${last.temp}°F (target ${u.tmin}-${u.tmax}°F)`);
      flagged.push({ name: u.name, location: u.location || "", reasons: reasons.join(", ") || "flagged" });
    }
  });

  const compliant = units.length - flagged.length - notChecked.length;
  return { flagged, notChecked, compliant };
}

async function generateReportForSite(siteKey, tz) {
  const unitsSnap = await db.ref(`refrigeration/sites/${siteKey}/units`).get();
  if (!unitsSnap.exists()) return; // no units at this site, nothing to report
  const unitsObj = unitsSnap.val();
  const units = Object.keys(unitsObj).map((id) => ({ id, ...unitsObj[id] }));

  const todayKey = localDateKeyInTz(new Date(), tz);

  const reportsRef = db.ref(`refrigeration/sites/${siteKey}/dailyReports`);
  const reportsSnap = await reportsRef.get();
  const existing = reportsSnap.exists() ? Object.values(reportsSnap.val()) : [];
  const alreadyExists = existing.some((r) => r.date === todayKey);
  if (alreadyExists) {
    console.log(`[${siteKey}] Report for ${todayKey} already exists — skipping.`);
    return;
  }

  const snap = buildFullSnapshot(units, todayKey, tz);

  const report = {
    id: uid(),
    date: todayKey,
    submittedBy: "System (Cloud Function, 11:59 PM)",
    submittedAt: new Date().toISOString(),
    auto: true,
    totalUnits: snap.totalInService,
    openCount: snap.openCount,
    closedCount: snap.closedCount,
    compliantCount: snap.compliant,
    flaggedCount: snap.flagged.length,
    notCheckedCount: snap.notChecked.length,
    checkedUnits: snap.checkedUnits,
    flaggedUnits: snap.flagged,
    notCheckedUnits: snap.notChecked,
    closedUnits: snap.closedUnits,
    stats7: buildPeriodStats(units, todayKey, 7, tz),
    stats30: buildPeriodStats(units, todayKey, 30, tz),
  };

  await reportsRef.child(report.id).set(report);
  console.log(`[${siteKey}] Auto-generated report for ${todayKey}: ${snap.flagged.length} flagged, ${snap.notChecked.length} not checked, ${snap.compliant} compliant.`);
}

async function runGroup(group) {
  for (const siteKey of group.sites) {
    try {
      await generateReportForSite(siteKey, group.tz);
    } catch (err) {
      console.error(`Failed generating report for ${siteKey}:`, err);
    }
  }
}

// Fires at 23:59 America/New_York — covers PARF, KRF, GARF.
exports.dailyReportEastern = onSchedule(
  { schedule: "59 23 * * *", timeZone: SITE_TIMEZONES.eastern.tz },
  async () => {
    await runGroup(SITE_TIMEZONES.eastern);
  }
);

// Fires at 23:59 America/Chicago — covers SRF.
exports.dailyReportCentral = onSchedule(
  { schedule: "59 23 * * *", timeZone: SITE_TIMEZONES.central.tz },
  async () => {
    await runGroup(SITE_TIMEZONES.central);
  }
);

// ============================================================================
// Failure SMS alerts — 30-minute batch
// ============================================================================
// The app queues an alert record when a check puts a unit out of compliance.
// This sweeps every site every 30 minutes and sends ONE text per manager
// covering everything queued in that window, rather than a message per unit —
// a crew member working through a round of failing units would otherwise
// trigger a burst of separate texts.
//
// Trade-off worth knowing: a failure can wait up to 30 minutes before anyone's
// phone buzzes. The app flags it on screen immediately either way.
//
// Delivery status is written back onto each record so the Alert Log shows what
// actually went out. A text that silently fails is worse than no alerting,
// because you'd assume someone was told.

const { onSchedule: onScheduleAlerts } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");

const TWILIO_ACCOUNT_SID = defineSecret("TWILIO_ACCOUNT_SID");
const TWILIO_AUTH_TOKEN = defineSecret("TWILIO_AUTH_TOKEN");
const TWILIO_FROM_NUMBER = defineSecret("TWILIO_FROM_NUMBER");

const ALL_SITES = ["parf", "srf", "krf", "garf", "test"];

// Twilio wants E.164 (+15555551212). Accept whatever people typed.
function toE164(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^0-9]/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  if (String(raw).trim().startsWith("+")) return String(raw).trim();
  return null;
}

async function sweepSite(siteKey, client, from) {
  const ref = db.ref(`refrigeration/sites/${siteKey}/alertLog`);
  const snap = await ref.get();
  if (!snap.exists()) return 0;

  const all = snap.val();
  const queued = Object.keys(all)
    .map((id) => ({ id, ...all[id] }))
    .filter((a) => a.smsStatus === "queued");
  if (queued.length === 0) return 0;

  // Everyone who should be texted across this batch, de-duplicated by number.
  const byPhone = new Map();
  queued.forEach((a) => {
    (a.smsTo || []).forEach((r) => {
      const to = toE164(r.phone);
      if (to && !byPhone.has(to)) byPhone.set(to, r.name);
    });
  });

  if (byPhone.size === 0) {
    await Promise.all(queued.map((a) => ref.child(a.id).update({ smsStatus: "no-phone-numbers" })));
    return 0;
  }

  const lines = queued.map((a) => `• ${a.booth || ""} ${a.unitName || ""} — ${a.reasons || "out of compliance"}`);
  const siteName = (queued[0] && queued[0].site) || siteKey;
  const body =
    `REFRIGERATION ALERT — ${String(siteName).toUpperCase()}\n` +
    `${queued.length} unit${queued.length === 1 ? "" : "s"} out of compliance:\n` +
    lines.join("\n");

  let sent = 0;
  const failures = [];
  for (const [to, name] of byPhone.entries()) {
    try {
      await client.messages.create({ body, from, to });
      sent++;
    } catch (err) {
      console.error(`SMS to ${name} (${to}) failed:`, err && err.message);
      failures.push(`${name}: ${(err && err.message) || "send failed"}`);
    }
  }

  const status = sent > 0 ? "sent" : "failed";
  const processedAt = new Date().toISOString();
  await Promise.all(
    queued.map((a) =>
      ref.child(a.id).update({
        smsStatus: status,
        smsSentCount: sent,
        smsBatchSize: queued.length,
        smsError: failures.length ? failures.join("; ") : null,
        smsProcessedAt: processedAt,
      })
    )
  );

  console.log(`[${siteKey}] Batch: ${queued.length} alert(s), ${sent}/${byPhone.size} recipients texted.`);
  return sent;
}

exports.sendQueuedAlertSms = onScheduleAlerts(
  {
    schedule: "every 30 minutes",
    timeZone: "America/New_York",
    secrets: [TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER],
  },
  async () => {
    let client;
    try {
      client = require("twilio")(TWILIO_ACCOUNT_SID.value(), TWILIO_AUTH_TOKEN.value());
    } catch (err) {
      console.error("Twilio init failed:", err);
      return;
    }
    const from = TWILIO_FROM_NUMBER.value();
    for (const siteKey of ALL_SITES) {
      try {
        await sweepSite(siteKey, client, from);
      } catch (err) {
        console.error(`Sweep failed for ${siteKey}:`, err);
      }
    }
  }
);

// ============================================================================
// 1:00 PM daily report email
// ============================================================================
// Emails yesterday's report to the F&B Director and GM at 1:00 PM local.
// morning. The email carries the numbers and the lists inline, plus a deep link
// that opens that exact report in the app — where the PDF download button lives.
// (EmailJS can't attach a file, so the PDF stays one tap away rather than
// riding along. Attaching it would mean standing up a separate mail vendor.)
//
// Recipients come from refrigeration/sites/{site}/reportEmailTo when set, so
// the list can change without a redeploy. DEFAULT_REPORT_EMAILS is the fallback.
//
// REQUIRES: the EMAILJS_PRIVATE_KEY secret, and "Allow EmailJS API for
// non-browser applications" switched on in the EmailJS account (Account → Security).

const EMAILJS_PRIVATE_KEY = defineSecret("EMAILJS_PRIVATE_KEY");
const EMAILJS_PUBLIC_KEY = "SJmpLfL-sFiy6y2Nb";
const EMAILJS_SERVICE_ID = "service_v0j6rog";
const EMAILJS_TEMPLATE_ID = "template_o7hjtda";
const APP_URL = "https://refrigeration.lancelotbiz.com/";

const DEFAULT_REPORT_EMAILS = {
  parf: ["daniel@parenfaire.com", "scott@parenfaire.com"],
};

const SITE_NAMES = {
  parf: "Pennsylvania Renaissance Faire",
  srf: "Scarborough Renaissance Festival",
  krf: "King Richard's Faire",
  garf: "Georgia Renaissance Festival",
  test: "Sandbox",
};

function isOff(u) {
  return u.runtime === "off";
}

// The previous calendar day in the site's own timezone.
function yesterdayKeyInTz(tz) {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return localDateKeyInTz(d, tz);
}

// Full picture for one day: who got temped, what was out of range, what nobody
// touched, and what's switched off. Mirrors buildReportSnapshotForDate() in the app.
function buildFullSnapshot(units, dateKey, tz) {
  const flagged = [];
  const notChecked = [];
  const checkedUnits = [];
  const inService = units.filter((u) => !isOff(u));
  const closedUnits = units.filter(isOff).map((u) => {
    const last = (u.history || []).slice().sort((a, b) => new Date(a.at) - new Date(b.at)).slice(-1)[0];
    return { name: u.name, location: u.location || "", note: (last && last.notes) || "" };
  });

  inService.forEach((u) => {
    const checksThatDay = (u.history || []).filter((h) => {
      if (h.entryType && h.entryType !== "check") return false;
      return localDateKeyInTz(new Date(h.at), tz) === dateKey;
    });
    if (checksThatDay.length === 0) {
      if (!isMarkedOffForDate(u, dateKey, tz)) {
        notChecked.push({
          name: u.name,
          location: u.location || "",
          assignedTo: u.assignedUserNames && u.assignedUserNames.length ? u.assignedUserNames.join(", ") : "Unassigned",
        });
      }
      return;
    }
    const last = checksThatDay.slice().sort((a, b) => new Date(a.at) - new Date(b.at)).slice(-1)[0];
    const bad = last.fans === false || last.compressor === false || last.temp < u.tmin || last.temp > u.tmax;
    checkedUnits.push({
      name: u.name,
      location: u.location || "",
      tempText: last.temp === null || last.temp === undefined ? "—" : `${last.temp}°F`,
      target: `${u.tmin}-${u.tmax}°F`,
      by: last.by || "",
      checks: checksThatDay.length,
      inRange: !bad,
    });
    if (bad) {
      const reasons = [];
      if (last.fans === false) reasons.push("fans down");
      if (last.compressor === false) reasons.push("compressor down");
      if (last.temp < u.tmin || last.temp > u.tmax) reasons.push(`${last.temp}°F (target ${u.tmin}-${u.tmax}°F)`);
      flagged.push({ name: u.name, location: u.location || "", reasons: reasons.join(", ") || "flagged" });
    }
  });

  return {
    flagged,
    notChecked,
    checkedUnits,
    closedUnits,
    compliant: inService.length - flagged.length - notChecked.length,
    openCount: inService.length,
    closedCount: closedUnits.length,
    totalInService: inService.length,
  };
}

// Rolling window in unit-days, so 7-day and 30-day are comparable. Days before a
// unit's first activity, and days it was marked off, don't count against it.
function buildPeriodStats(units, endDateKey, days, tz) {
  const end = new Date(endDateKey + "T12:00:00Z");
  const dayKeys = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(end);
    d.setDate(d.getDate() - i);
    dayKeys.push(localDateKeyInTz(d, tz));
  }
  const keySet = new Set(dayKeys);
  let expected = 0;
  let checked = 0;
  let outOfRange = 0;

  units.filter((u) => !isOff(u)).forEach((u) => {
    const hist = u.history || [];
    const times = hist.map((h) => h.at).filter(Boolean).sort();
    if (!times.length) return;
    const firstSeen = localDateKeyInTz(new Date(times[0]), tz);
    const checkedDays = {};
    const offDays = new Set();
    hist.forEach((h) => {
      const k = localDateKeyInTz(new Date(h.at), tz);
      if (!keySet.has(k)) return;
      const t = h.entryType || "check";
      if (t === "check") {
        const bad = h.fans === false || h.compressor === false || h.temp < u.tmin || h.temp > u.tmax;
        if (!(k in checkedDays) || new Date(h.at) >= new Date(checkedDays[k].at)) checkedDays[k] = { at: h.at, bad };
      } else if (t === "off") offDays.add(k);
    });
    dayKeys.forEach((k) => {
      if (k < firstSeen) return;
      if (offDays.has(k)) return;
      expected++;
      if (checkedDays[k]) {
        checked++;
        if (checkedDays[k].bad) outOfRange++;
      }
    });
  });

  return {
    days,
    expected,
    checked,
    outOfRange,
    checkedPct: expected ? Math.round((checked / expected) * 100) : null,
    inRangePct: checked ? Math.round(((checked - outOfRange) / checked) * 100) : null,
  };
}

function emailBody(siteKey, dateKey, snap, stats7, stats30, reportId) {
  const checked = snap.checkedUnits.length;
  const checkedPct = snap.openCount ? Math.round((checked / snap.openCount) * 100) : 0;
  const inRangePct = checked ? Math.round(((checked - snap.flagged.length) / checked) * 100) : 0;
  const L = [];

  L.push(`REFRIGERATION DAILY REPORT — ${dateKey}`);
  L.push(SITE_NAMES[siteKey] || siteKey.toUpperCase());
  L.push("");
  L.push(`${checkedPct}% checked  (${checked} of ${snap.openCount} open units)`);
  L.push(`${inRangePct}% in range  (${snap.flagged.length} out of range)`);
  L.push(`${snap.openCount} units open  ·  ${snap.closedCount} closed / out of service`);
  L.push("");

  const block = (title, rows, lineFn) => {
    L.push(`${title.toUpperCase()} (${rows.length})`);
    if (!rows.length) {
      L.push("  none");
    } else {
      rows.forEach((r) => {
        const where = r.location ? ` (${r.location})` : "";
        const detail = lineFn(r);
        L.push(`  • ${r.name}${where}${detail ? ` — ${detail}` : ""}`);
      });
    }
    L.push("");
  };

  block("Temped", snap.checkedUnits, (r) =>
    `${r.tempText}, target ${r.target}${r.by ? `, ${r.by}` : ""}${r.checks > 1 ? `, ${r.checks} checks` : ""}`);
  block("Out of range", snap.flagged, (r) => r.reasons);
  block("Not checked", snap.notChecked, (r) => `assigned to ${r.assignedTo}`);

  L.push("TREND");
  const statLine = (label, s) => {
    if (!s || !s.expected) return;
    L.push(`  ${label}: ${s.checkedPct}% checked (${s.checked} of ${s.expected} unit-days) · ` +
      `${s.inRangePct == null ? "—" : s.inRangePct + "%"} in range · ${s.outOfRange} out of range`);
  };
  statLine("Last 7 days", stats7);
  statLine("Last 30 days", stats30);
  L.push("");

  block("Closed / out of service", snap.closedUnits, (r) => r.note);

  L.push(`Open this report (PDF download inside): ${APP_URL}?report=${reportId}`);
  L.push("");
  L.push("Sent automatically at 1:00 PM by the Refrigeration Tracker.");
  return L.join("\n");
}

async function sendViaEmailJs(toEmail, subject, body, privateKey) {
  const res = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      service_id: EMAILJS_SERVICE_ID,
      template_id: EMAILJS_TEMPLATE_ID,
      user_id: EMAILJS_PUBLIC_KEY,
      accessToken: privateKey,
      template_params: { to_email: toEmail, subject, report_body: body, sent_by: "Refrigeration Tracker (5:00 AM)" },
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`EmailJS ${res.status}: ${text.slice(0, 200)}`);
  }
}

// reportEmailTo is hand-edited in the Firebase console, so take it in whatever
// shape it arrives: one comma-separated string, a list, or a set of children.
// Everything gets flattened to text and scanned for addresses, which means a
// stray quote, index prefix or trailing comma can't break the send.
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function extractEmails(val) {
  if (val === null || val === undefined) return [];
  let text;
  if (typeof val === "string") text = val;
  else if (Array.isArray(val)) text = val.join(" ");
  else if (typeof val === "object") text = JSON.stringify(val);
  else text = String(val);
  const found = text.match(EMAIL_RE) || [];
  return [...new Set(found.map((e) => e.toLowerCase()))];
}

async function recipientsForSite(siteKey) {
  const snap = await db.ref(`refrigeration/sites/${siteKey}/reportEmailTo`).get();
  if (snap.exists()) {
    const emails = extractEmails(snap.val());
    if (emails.length) return emails;
    console.warn(`[${siteKey}] reportEmailTo is set but holds no valid address — using the default list.`);
  }
  return DEFAULT_REPORT_EMAILS[siteKey] || [];
}

async function emailDailyReportForSite(siteKey, tz, privateKey) {
  const to = await recipientsForSite(siteKey);
  if (!to.length) return; // nobody configured for this site — nothing to send

  const unitsSnap = await db.ref(`refrigeration/sites/${siteKey}/units`).get();
  if (!unitsSnap.exists()) return;
  const unitsObj = unitsSnap.val();
  const units = Object.keys(unitsObj).map((id) => ({ id, ...unitsObj[id] }));

  const dateKey = yesterdayKeyInTz(tz);
  const snap = buildFullSnapshot(units, dateKey, tz);
  const stats7 = buildPeriodStats(units, dateKey, 7, tz);
  const stats30 = buildPeriodStats(units, dateKey, 30, tz);

  // Attach the day's detail to the stored report so the deep link opens the
  // same lists the email showed. If the 11:59 PM job never ran, write one now —
  // better a report generated at 1 PM than a gap in the history.
  const reportsRef = db.ref(`refrigeration/sites/${siteKey}/dailyReports`);
  const reportsSnap = await reportsRef.get();
  const all = reportsSnap.exists() ? reportsSnap.val() : {};
  let reportId = Object.keys(all).find((k) => all[k] && all[k].date === dateKey);

  const payload = {
    date: dateKey,
    totalUnits: snap.totalInService,
    openCount: snap.openCount,
    closedCount: snap.closedCount,
    compliantCount: snap.compliant,
    flaggedCount: snap.flagged.length,
    notCheckedCount: snap.notChecked.length,
    checkedUnits: snap.checkedUnits,
    flaggedUnits: snap.flagged,
    notCheckedUnits: snap.notChecked,
    closedUnits: snap.closedUnits,
    stats7,
    stats30,
  };

  if (reportId) {
    await reportsRef.child(reportId).update(payload);
  } else {
    reportId = uid();
    await reportsRef.child(reportId).set({
      id: reportId,
      submittedBy: "System (Cloud Function, 1:00 PM)",
      submittedAt: new Date().toISOString(),
      auto: true,
      ...payload,
    });
  }

  const subject = `Refrigeration Daily Report — ${dateKey} — ${snap.flagged.length} out of range, ${snap.notChecked.length} not checked`;
  const body = emailBody(siteKey, dateKey, snap, stats7, stats30, reportId);

  const failures = [];
  for (const addr of to) {
    try {
      await sendViaEmailJs(addr, subject, body, privateKey);
      console.log(`[${siteKey}] 1 PM report for ${dateKey} emailed to ${addr}`);
    } catch (err) {
      console.error(`[${siteKey}] email to ${addr} failed:`, err && err.message);
      failures.push(`${addr}: ${(err && err.message) || "send failed"}`);
    }
  }
  await reportsRef.child(reportId).update({
    emailedAt: new Date().toISOString(),
    emailedTo: to.join(", "),
    emailError: failures.length ? failures.join("; ") : null,
  });
}

async function runEmailGroup(group, privateKey) {
  for (const siteKey of group.sites) {
    try {
      await emailDailyReportForSite(siteKey, group.tz, privateKey);
    } catch (err) {
      console.error(`1 PM email failed for ${siteKey}:`, err);
    }
  }
}

// 1:00 PM America/New_York — PARF, KRF, GARF.
exports.dailyReportEmailEastern = onSchedule(
  { schedule: "0 13 * * *", timeZone: SITE_TIMEZONES.eastern.tz, secrets: [EMAILJS_PRIVATE_KEY] },
  async () => {
    await runEmailGroup(SITE_TIMEZONES.eastern, EMAILJS_PRIVATE_KEY.value());
  }
);

// 1:00 PM America/Chicago — SRF.
exports.dailyReportEmailCentral = onSchedule(
  { schedule: "0 13 * * *", timeZone: SITE_TIMEZONES.central.tz, secrets: [EMAILJS_PRIVATE_KEY] },
  async () => {
    await runEmailGroup(SITE_TIMEZONES.central, EMAILJS_PRIVATE_KEY.value());
  }
);

// ---------- Server-side PIN login (see pin-login.js) ----------
const pinLogin = require("./pin-login");
exports.rtLogin = pinLogin.rtLogin;
exports.rtLogout = pinLogin.rtLogout;
exports.rtSetPin = pinLogin.rtSetPin;
exports.rtForgotPin = pinLogin.rtForgotPin;
