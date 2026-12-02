import { sendMessage, answerCallback, editMessage } from "../telegram.js";
import { getOpenShift, getOpenShiftOnDate, getShiftsOnDate, checkIn, checkOut, appendDayAttendance, deleteShiftsByIds, deleteDayAttendance, todayMinutes, workedMinutesSince, payrollDistributionSince, createPayrollSegment, choosePayrollSegment, closeOpenPayrollSegments } from "../db/attendance.js";
import { formatTime, formatDuration, formatToman, formatDate, startOfLocalDayIso, startOfLocalMonthIso, localDateKey } from "../utils/time.js";
import { mergeAttendanceIntervals } from "../utils/attendance.js";
import { PAYROLL_EMPLOYEE_IDS } from "../db/users.js";

export const HOURLY_RATE_TOMAN = 17000;

// ورودی‌های متنی تلگرام را مستقل از شکل ارقام و جداکننده‌ها به داده استاندارد تبدیل می‌کنیم.
function employeeOnly(user) {
  return user?.role === "employee";
}

function normalizeDigits(value) {
  return String(value).replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
}

function jalaliToGregorianKey(jy, jm, jd) {
  const formatter = new Intl.DateTimeFormat("en-US-u-ca-persian-nu-latn", {
    timeZone: "UTC", year: "numeric", month: "numeric", day: "numeric",
  });
  const start = new Date(Date.UTC(jy + 621, 2, 1, 12));
  for (let i = 0; i < 400; i++) {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + i);
    const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
    if (Number(parts.year) === jy && Number(parts.month) === jm && Number(parts.day) === jd) {
      return date.toISOString().slice(0, 10);
    }
  }
  return null;
}

function parseDateKey(raw) {
  const normalized = normalizeDigits(raw);
  const match = normalized.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/);
  if (!match) throw new Error("تاریخ نامعتبر است. نمونه صحیح: 1405/08/24 یا 2026-11-15");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year >= 1200 && year <= 1600) {
    const key = jalaliToGregorianKey(year, month, day);
    if (!key) throw new Error("تاریخ شمسی معتبر نیست.");
    return key;
  }

  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error("تاریخ معتبر نیست.");
  }
  const date = new Date(Date.UTC(year, month - 1, day, 12));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error("تاریخ میلادی معتبر نیست.");
  }
  return date.toISOString().slice(0, 10);
}

function localDateTimeToIso(dayKey, hour, minute, tz) {
  const [year, month, day] = dayKey.split("-").map(Number);
  const guess = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(guess);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const represented = Date.UTC(
    Number(values.year), Number(values.month) - 1, Number(values.day),
    Number(values.hour), Number(values.minute), Number(values.second),
  );
  const offset = represented - guess.getTime();
  return new Date(guess.getTime() - offset).toISOString();
}

function getDayBounds(dayKey, tz) {
  const [year, month, day] = dayKey.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1, 12)).toISOString().slice(0, 10);
  return { dayStart: localDateTimeToIso(dayKey, 0, 0, tz), dayEnd: localDateTimeToIso(next, 0, 0, tz) };
}

// ثبت دسته‌ای ورود/خروج تاریخی؛ داده خام حفظ می‌شود و فقط در گزارش ادغام می‌شود.
export async function handleAppendAttendance({ env, chatId, user, commands = [] }) {
  if (!employeeOnly(user)) return sendMessage(env, chatId, "این بخش فقط برای حساب‌های کارمندی فعال است.");
  const tz = env.TIMEZONE || "Asia/Tehran";
  try {
    if (!commands.length || commands.length % 2 !== 0) throw new Error("برای هر ورود باید خروج همان شیفت را هم وارد کنی؛ سوابق قبلی حفظ می‌شوند.");
    const parsed = commands.map((item) => ({ type: item.command, value: parseAttendanceTimestamp(item.args, tz) }));
    if (parsed.some((x) => !x.value.hasExplicitDate)) throw new Error("برای ثبت چند شیفت، تاریخ را در تمام دستورها بنویس.");
    const dayKey = parsed[0].value.dayKey;
    if (parsed.some((x) => x.value.dayKey !== dayKey)) throw new Error("تمام دستورها باید مربوط به یک تاریخ باشند.");
    const shifts = [];
    for (let i = 0; i < parsed.length; i += 2) {
      const entry = parsed[i], exit = parsed[i + 1];
      if (entry.type !== "/in" || exit.type !== "/out") throw new Error("ترتیب هر شیفت باید /in و سپس /out باشد.");
      const start = new Date(entry.value.at).getTime(), end = new Date(exit.value.at).getTime();
      if (end <= start) throw new Error("زمان خروج باید بعد از ورود همان شیفت باشد.");
      // هم‌پوشانی بین جفت‌های جدید نیز مجاز است؛ در نمای نهایی به یک بازه تبدیل می‌شوند.
      shifts.push({ check_in: entry.value.at, check_out: exit.value.at, duration_minutes: Math.round((end - start) / 60000) });
    }
    const bounds = getDayBounds(dayKey, tz);
    const existing = await getShiftsOnDate(env, user.telegram_id, bounds.dayStart, bounds.dayEnd);
    // ادغام با سوابق قبلی برای نمایش زمان یکتا؛ رکوردهای اصلی فقط افزوده می‌شوند و حذف نمی‌شوند.
    const mergedDay = mergeAttendanceIntervals([...existing, ...shifts]);
    await appendDayAttendance(env, user.telegram_id, shifts);
    const total = mergedDay.filter((item) => !item.open).reduce((sum, item) => sum + item.duration_minutes, 0);
    return sendMessage(env, chatId, "✅ " + shifts.length + " رکورد شیفت جدید ثبت شد.\nسوابق قبلی حفظ شدند و بازه‌های هم‌پوشان ادغام می‌شوند.\n⏱ مجموع زمان یکتای بازه‌های بسته روز: " + formatDuration(total));
  } catch (error) {
    return sendMessage(env, chatId, "⚠️ " + error.message + "\nنمونه:\n/in 09:00 1405/08/24\n/out 12:00 1405/08/24");
  }
}

// گزارش روزانه بر اساس بازه‌های ادغام‌شده؛ شماره‌ها در فرمان حذف نیز به همین گروه‌ها اشاره می‌کنند.
export async function handleInfo({ env, chatId, user, args = [] }) {
  if (!employeeOnly(user)) return sendMessage(env, chatId, "این بخش فقط برای حساب‌های کارمندی فعال است.");
  try {
    if (args.length !== 1) throw new Error("تاریخ را وارد کن؛ نمونه: /info 1405/08/24");
    const tz = env.TIMEZONE || "Asia/Tehran";
    const dayKey = parseDateKey(args[0]);
    const bounds = getDayBounds(dayKey, tz);
    const rawShifts = await getShiftsOnDate(env, user.telegram_id, bounds.dayStart, bounds.dayEnd);
    const shifts = mergeAttendanceIntervals(rawShifts);
    if (!shifts.length) return sendMessage(env, chatId, "برای " + formatDate(bounds.dayStart, tz) + " هیچ شیفتی ثبت نشده است.");
    const dateParts = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
      timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric",
    }).formatToParts(new Date(bounds.dayStart));
    const dateValues = Object.fromEntries(dateParts.map((part) => [part.type, part.value]));
    const prettyDate = dateValues.weekday + "، " + dateValues.day + " " + dateValues.month + " " + dateValues.year;
    const clock = (iso) => new Intl.DateTimeFormat("fa-IR", {
      timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date(iso));
    const sections = shifts.map((s, i) => [
      "🔹 شیفت " + (i + 1) + (s.check_out ? "  •  بسته‌شده" : "  •  🔴 باز"),
      "🟢 ورود: " + clock(s.check_in),
      "🔴 خروج: " + (s.check_out ? clock(s.check_out) : "ثبت نشده"),
      "⏱ مدت: " + (s.open ? "در حال محاسبه" : formatDuration(s.duration_minutes)),
    ].join("\n"));
    const closedGroups = mergeAttendanceIntervals(rawShifts.filter((s) => s.check_out));
    const total = closedGroups.reduce((sum, s) => sum + s.duration_minutes, 0);
    const closedCount = closedGroups.length;
    const message = [
      "📋 گزارش شیفت‌های روزانه",
      "📅 " + prettyDate,
      "━━━━━━━━━━━━━━",
      sections.join("\n\n"),
      "━━━━━━━━━━━━━━",
      "📊 خلاصه گزارش",
      "• تعداد کل بازه‌های ادغام‌شده: " + shifts.length,
      "• شیفت‌های بسته: " + closedCount,
      "⏱ مجموع زمان شیفت‌های بسته: " + formatDuration(total),
    ].join("\n");
    return sendMessage(env, chatId, message);
  } catch (error) { return sendMessage(env, chatId, "⚠️ " + error.message); }
}

// حذف یک بازه ادغام‌شده باید تمام رکوردهای خام سازنده آن بازه را حذف کند.
export async function handleDeleteAttendance({ env, chatId, user, args = [] }) {
  if (!employeeOnly(user)) return sendMessage(env, chatId, "این بخش فقط برای حساب‌های کارمندی فعال است.");
  try {
    if (!args.length) throw new Error("نمونه: /delete 1405/08/24 2 یا /delete 2 1405.8.24");
    const tz = env.TIMEZONE || "Asia/Tehran";
    // تاریخ را از هر جای آرگومان‌ها پیدا می‌کنیم؛ ترتیب تاریخ و شماره بازه مهم نیست.
    const dateIndex = args.findIndex((value) => /^\d{4}[./-]\d{1,2}[./-]\d{1,2}$/.test(normalizeDigits(value)));
    if (dateIndex < 0) throw new Error("تاریخ را در دستور وارد کن؛ نمونه: /delete 2 1405.8.24");
    const dateRaw = args[dateIndex];
    const dayKey = parseDateKey(dateRaw);
    const indexes = args.filter((_, index) => index !== dateIndex).map((value) => Number(normalizeDigits(value)));
    const bounds = getDayBounds(dayKey, tz);
    const rawShifts = await getShiftsOnDate(env, user.telegram_id, bounds.dayStart, bounds.dayEnd);
    const shifts = mergeAttendanceIntervals(rawShifts);
    if (!shifts.length) return sendMessage(env, chatId, "برای این تاریخ شیفتی پیدا نشد.");
    if (!indexes.length) {
      return sendMessage(env, chatId, "⚠️ تأیید حذف تمام " + rawShifts.length + " رکورد در " + shifts.length + " بازه روز " + formatDate(bounds.dayStart, tz) + "\nاین کار قابل بازگشت نیست. مطمئنی؟", {
        reply_markup: { inline_keyboard: [[{ text: "🗑 بله، حذف همه شیفت‌ها", callback_data: "attdel:" + dayKey }], [{ text: "انصراف", callback_data: "attcancel" }]] }
      });
    }
    if (indexes.some(n => !Number.isInteger(n) || n < 1 || n > shifts.length)) throw new Error("شماره بازه باید بین ۱ تا " + shifts.length + " باشد. برای دیدن شماره‌ها /info " + dateRaw + " را بزن.");
    const unique = [...new Set(indexes)];
    const ids = unique.flatMap((n) => shifts[n - 1].ids);
    await deleteShiftsByIds(env, user.telegram_id, ids);
    return sendMessage(env, chatId, "✅ بازه‌های " + unique.sort((x, y) => x - y).join("، ") + " از " + formatDate(bounds.dayStart, tz) + " حذف شدند.");
  } catch (error) { return sendMessage(env, chatId, "⚠️ " + error.message); }
}

export async function handleAttendanceCallback({ env, callback, user }) {
  const data = String(callback.data || "");
  await answerCallback(env, callback.id);
  if (!employeeOnly(user)) return;
  if (data === "attcancel") return sendMessage(env, callback.message?.chat?.id, "حذف لغو شد؛ اطلاعات تغییری نکرد.");
  const payrollMatch = data.match(/^attpay:(\d+):(abbas|sadegh|shared)$/);
  if (payrollMatch) {
    if (!PAYROLL_EMPLOYEE_IDS.includes(Number(user.telegram_id))) return;
    const mode = payrollMatch[2];
    const changed = await choosePayrollSegment(env, Number(payrollMatch[1]), mode, user.telegram_id);
    if (!changed) return sendMessage(env, callback.message?.chat?.id, "این انتخاب قبلاً ثبت شده یا دیگر قابل تغییر نیست.");
    const labels = { abbas: "عباس", sadegh: "صادق", shared: "مشترک" };
    const message = callback.message;
    if (message?.chat?.id && message?.message_id && message?.text) {
      await editMessage(env, message.chat.id, message.message_id, message.text, { reply_markup: { inline_keyboard: [] } });
    }
    return sendMessage(env, callback.message?.chat?.id, "✅ نوع محاسبه حقوق این بازه ثبت شد: " + labels[mode]);
  }
  const match = data.match(/^attdel:(\d{4}-\d{2}-\d{2})$/);
  if (!match) return;
  const tz = env.TIMEZONE || "Asia/Tehran";
  const bounds = getDayBounds(match[1], tz);
  const shifts = await getShiftsOnDate(env, user.telegram_id, bounds.dayStart, bounds.dayEnd);
  if (!shifts.length) return sendMessage(env, callback.message?.chat?.id, "شیفتی برای حذف باقی نمانده است.");
  await deleteDayAttendance(env, user.telegram_id, bounds.dayStart, bounds.dayEnd);
  return sendMessage(env, callback.message?.chat?.id, "✅ تمام " + shifts.length + " شیفت روز " + formatDate(bounds.dayStart, tz) + " حذف شدند.");
}

// تاریخ و ساعت جداگانه شناسایی می‌شوند؛ ترتیب نوشتن آن‌ها و نوع ارقام اهمیتی ندارد.
function parseAttendanceTimestamp(args, tz) {
  const parts = (args || []).map(normalizeDigits);
  const dateIndex = parts.findIndex((value) => /^\d{4}[./-]\d{1,2}[./-]\d{1,2}$/.test(value));
  const timeIndex = parts.findIndex((value) => /^\d{1,2}[:.]\d{1,2}$/.test(value));
  if (timeIndex < 0) {
    throw new Error("ساعت را وارد کن و در صورت نیاز تاریخ را هم بنویس؛ نمونه: /in 16:00 1405.8.20");
  }

  const [hour, minute] = parts[timeIndex].split(/[:.]/).map(Number);
  if (hour > 23 || minute > 59) throw new Error("ساعت واردشده معتبر نیست.");

  const now = new Date();
  const todayKey = localDateKey(now.toISOString(), tz);
  const hasExplicitDate = dateIndex >= 0;
  const dayKey = hasExplicitDate ? parseDateKey(parts[dateIndex]) : todayKey;
  if (parts.length !== (hasExplicitDate ? 2 : 1)) throw new Error("فقط یک ساعت و در صورت نیاز یک تاریخ وارد کن.");

  if (dayKey > todayKey) throw new Error("ثبت ساعت برای تاریخ آینده مجاز نیست.");
  const at = localDateTimeToIso(dayKey, hour, minute, tz);
  if (new Date(at).getTime() > now.getTime()) {
    throw new Error("زمان واردشده در آینده است و امکان ثبت آن وجود ندارد.");
  }
  return { at, dayKey, hasExplicitDate };
}

// ثبت ورود جاری یا دستی؛ وجود شیفت باز قبلی همچنان مانع ورود جدید است.
export async function handleCheckIn({ env, chatId, user, args = [], msg }) {
  if (!employeeOnly(user)) return sendMessage(env, chatId, "این بخش فقط برای حساب‌های کارمندی فعال است.");
  const tz = env.TIMEZONE || "Asia/Tehran";
  if (String(msg?.text || "").trim().match(/^\/in(?:@\w+)?$/i)) {
    return sendMessage(env, chatId, "⚠️ برای ثبت دستی ورود، ساعت را هم وارد کن. نمونه: /in 13:00");
  }
  let parsed;
  try {
    parsed = args.length ? parseAttendanceTimestamp(args, tz) : { at: new Date().toISOString(), dayKey: localDateKey(new Date().toISOString(), tz), hasExplicitDate: false };
  } catch (error) {
    return sendMessage(env, chatId, `⚠️ ${error.message}\nنمونه: /in 14:38 1405/08/24`);
  }

  const openShift = await getOpenShift(env, user.telegram_id);
  if (openShift) {
    return sendMessage(env, chatId,
      `⚠️ هنوز یک شیفت باز دارید (ورود: ${formatTime(openShift.check_in, tz)}). ابتدا خروج آن را ثبت کن.`
    );
  }

  const savedAt = await checkIn(env, user.telegram_id, parsed.at);
  const isPayrollEmployee = PAYROLL_EMPLOYEE_IDS.includes(Number(user.telegram_id));
  if (isPayrollEmployee) {
    const otherId = PAYROLL_EMPLOYEE_IDS.find((id) => id !== Number(user.telegram_id));
    const otherShift = await getOpenShift(env, otherId);
    if (otherShift && new Date(otherShift.check_in).getTime() < new Date(parsed.at).getTime()) {
      const segmentId = await createPayrollSegment(env, parsed.at, user.telegram_id);
      if (segmentId) {
        return sendMessage(env, chatId, `🔵 ورود ثبت شد\n🕒 ${formatTime(savedAt, tz)}`, {
          reply_markup: {
            inline_keyboard: [
              [
                { text: "صادق", callback_data: `attpay:${segmentId}:sadegh`, style: "primary" },
                { text: "عباس", callback_data: `attpay:${segmentId}:abbas`, style: "primary" }
              ],
              [{ text: "مشترک", callback_data: `attpay:${segmentId}:shared`, style: "success" }]
            ]
          }
        });
      }
    }
  }
  return sendMessage(env, chatId, `🔵 ورود ثبت شد\n🕒 ${formatTime(savedAt, tz)}`);
}

// خروج فقط شیفت باز همان تاریخ را می‌بندد و مدت را از timestampها محاسبه می‌کند.
export async function handleCheckOut({ env, chatId, user, args = [] }) {
  if (!employeeOnly(user)) return sendMessage(env, chatId, "این بخش فقط برای حساب‌های کارمندی فعال است.");
  const tz = env.TIMEZONE || "Asia/Tehran";
  let parsed;
  try {
    parsed = args.length ? parseAttendanceTimestamp(args, tz) : { at: new Date().toISOString(), dayKey: localDateKey(new Date().toISOString(), tz) };
  } catch (error) {
    return sendMessage(env, chatId, `⚠️ ${error.message}\nنمونه: /out 18:05 1405/08/24`);
  }
  const [year, month, day] = parsed.dayKey.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1, 12)).toISOString().slice(0, 10);
  const dayStart = localDateTimeToIso(parsed.dayKey, 0, 0, tz);
  const dayEnd = localDateTimeToIso(next, 0, 0, tz);
  const shift = await getOpenShiftOnDate(env, user.telegram_id, dayStart, dayEnd);
  if (!shift) return sendMessage(env, chatId, "⚠️ برای این تاریخ ورود بازی جهت ثبت خروج پیدا نشد.");
  if (new Date(parsed.at).getTime() <= new Date(shift.check_in).getTime()) {
    return sendMessage(env, chatId, "⚠️ زمان خروج نامعتبر است!\n\nساعت خروج باید بعد از ساعت ورود باشد.\n\nلطفاً ساعت و تاریخ ورود و خروج را بررسی و اصلاح کنید.\n\n💡 جهت اطلاعات بیشتر و مشاهده راهنمای ثبت ساعت، دستور /help را ارسال کنید.");
  }
  const { now, minutes } = await checkOut(env, shift, parsed.at);
  if (PAYROLL_EMPLOYEE_IDS.includes(Number(user.telegram_id))) {
    await closeOpenPayrollSegments(env, parsed.at);
  }
  return sendMessage(env, chatId, `🔴 خروج ثبت شد\n🕒 ${formatTime(now, env.TIMEZONE)}\n⏱ مدت این شیفت: ${formatDuration(minutes)}`);
}

// وضعیت حضور و زمان شخصی را نشان می‌دهد؛ جزئیات زمان مشترک فقط در صورت عبور از یک ساعت نمایش داده می‌شود.
function toPersianDigits(value) {
  return String(value).replace(/\d/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
}

function formatStatusDuration(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const hours = Math.floor(total / 60);
  const remainingMinutes = total % 60;
  if (hours && remainingMinutes) return toPersianDigits(`${hours} ساعت و ${remainingMinutes} دقیقه`);
  if (hours) return toPersianDigits(`${hours} ساعت`);
  return toPersianDigits(`${remainingMinutes} دقیقه`);
}

function formatStatusMoney(amountToman) {
  const thousands = (Number(amountToman) || 0) / 1000;
  return `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 }).format(thousands)} هزار تومان`;
}

function formatStatusDate(iso, tz) {
  return new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
    timeZone: tz, dateStyle: "full",
  }).format(new Date(iso));
}

function formatStatusTime(iso, tz) {
  return new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
    timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(iso));
}

export async function handleStatus({ env, chatId, user }) {
  if (!employeeOnly(user)) return sendMessage(env, chatId, "وضعیت حضور فقط برای حساب‌های کارمندی است.");
  const tz = env.TIMEZONE || "Asia/Tehran";
  const now = new Date();
  const todayStart = startOfLocalDayIso(localDateKey(now.toISOString(), tz), tz);
  const monthStart = startOfLocalMonthIso(now, tz);
  const shift = await getOpenShift(env, user.telegram_id);
  const done = await todayMinutes(env, user.telegram_id, todayStart);
  const todayWorked = await workedMinutesSince(env, user.telegram_id, todayStart);
  const monthWorked = await workedMinutesSince(env, user.telegram_id, monthStart);
  const state = shift ? `🟢 ورود ثبت‌شده: ${formatStatusTime(shift.check_in, tz)}` : "🔴 در حال حاضر شیفت بازی ندارید.";
  const todayPayroll = await payrollDistributionSince(env, todayStart, HOURLY_RATE_TOMAN);
  const monthPayroll = await payrollDistributionSince(env, monthStart, HOURLY_RATE_TOMAN);
  const employeeKey = String(user.telegram_id);
  const payrollEligible = PAYROLL_EMPLOYEE_IDS.includes(Number(user.telegram_id));
  const todayIncome = todayPayroll[employeeKey]?.incomeToman || 0;
  const monthIncome = monthPayroll[employeeKey]?.incomeToman || 0;
  const sharedMinutes = monthPayroll[employeeKey]?.sharedMinutes || 0;
  const sharedIncome = monthPayroll[employeeKey]?.sharedIncomeToman || 0;
  const sharedTotalIncome = Math.round(sharedMinutes * HOURLY_RATE_TOMAN / 60);
  const incomeSummary = payrollEligible
    ? `📊 مانیتورینگ درآمد\n💰 درآمد امروز: ${formatStatusMoney(todayIncome)}\n<b>💰 درآمد این ماه: ${formatStatusMoney(monthIncome)}</b>`
    : "📊 این حساب مشمول محاسبه حقوق نیست؛ اطلاعات حضور و غیاب همچنان ثبت می‌شود.";
  const sharedDetails = payrollEligible && sharedMinutes > 60
    ? `\n\n🤝 جزئیات زمان مشترک\n⏱ مجموع زمان مشترک: ${formatStatusDuration(sharedMinutes)}\n💰 مجموع مبلغ زمان مشترک: ${formatStatusMoney(sharedTotalIncome)}\n💵 سهم شما: ${formatStatusMoney(sharedIncome)}`
    : "";
  return sendMessage(env, chatId,
    `📅 ${formatStatusDate(now.toISOString(), tz)}\n\n${state}\nمجموع ساعت ثبت‌شده امروز: ${formatStatusDuration(Math.max(done, todayWorked))}\n\n${incomeSummary}\n⏱ مجموع ساعت کارکرد این ماه: ${formatStatusDuration(monthWorked)}${sharedDetails}`,
    { parse_mode: "HTML" }
  );
}
