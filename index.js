require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');
// googleapis підвантажуємо безпечно: якщо пакета немає у node_modules, сервер
// все одно стартує (не падає при деплої); недоступною буде лише синхронізація з Google Sheets.
let google = null;
try { ({ google } = require('googleapis')); }
catch (e) { console.error('[WARN] googleapis не встановлено — Google Sheets вимкнено:', e.message); }

const SHEET_ID = '132hHyGfehSWe6mkpmKBUhUBsJtPGLPjPZH84d1HuvXI';
const SERVICE_ACCOUNT = {
  type: 'service_account',
  project_id: 'ikorka-schedule',
  private_key_id: process.env.GOOGLE_KEY_ID,
  private_key: (process.env.GOOGLE_PRIVATE_KEY||'').replace(/\\n/g,'\n'),
  client_email: 'ikorka-schedule@ikorka-schedule.iam.gserviceaccount.com',
  client_id: '110402235356036667065',
  token_uri: 'https://oauth2.googleapis.com/token',
};

// ── Групи відділів ───────────────────────────────────────────
// Продажі — ЗП по % виконання плану
// vin_op (Вінниця — Відділ продажу) — по аналогії з РЗПК-Роздріб Дніпра
const SALES_DEPTS = ['rzpk','retail','wholesale','resellers','hot','vin_op'];
// Реактивація/Відмови — ЗП по кількості замовлень
const ORDER_DEPTS = ['refuse','reactivation'];

// ── Нові формули ЗП РЗПК (роздріб/малий опт/ресейл) — чинні з вересня 2026,
// повністю замінюють старі percent_plan/рол-based формули для ВСЬОГО
// відділу rzpk. Місяці ДО цієї дати рахуються за старими формулами
// (як і раніше — жодних змін заднім числом).
const RZPK_NEW_SCHEMES_CUTOVER_YM = '2026-09';

// ═══════════════════════════════════════════════════════════
// РЗПК РОЗДРІБ — менеджер
// До 10.2026: стара формула (оклад 20000 + бонус за показники до 6000 +
// бонус за план 4000-10000 - штраф за повернення понад 6% × 1.5% факту).
// З 10.2026: грейдова система (Джун/Мідл/Топ) — база 15000/20000/25000,
// бонус1 за показники (за грейдом), бонус2 за % виконання плану (за
// грейдом, без стелі з 121% — фіксована сума + 4% від суми перевищення
// понад поріг 121%), штраф за повернення = % перевищення понад 6% від
// суми (бонус1+бонус2). Перший місяць роботи (будь-коли) — фіксована
// ставка 20000, без прив'язки до грейду.
// Доплата за переробіток (чинна з вересня 2026, тобто з усіх місяців,
// де взагалі викликається ця функція): +800 грн за кожен відпрацьований
// день понад 22 — потрапляє у виплату 15-го (payout2/remainder), бо
// аванс (payout1) — це фіксовано 50% від базової ставки.
// ═══════════════════════════════════════════════════════════
const RZPK_RETAIL_GRADE_CUTOVER_YM = '2026-10';
const OVERTIME_DAY_BONUS = 800;
// Малий опт і Ресейл (менеджери МО/B2B, тімлід МО/Ресейл, старший МО) —
// +1000 грн за кожен день понад норму 22 (з вересня 2026). Роздріб — 800.
const OVERTIME_DAY_BONUS_WHOLESALE = 1000;
const RETAIL_GRADE_BASE = { jun: 15000, mid: 20000, top: 25000 };
const RETAIL_BONUS1_TABLE = {
  jun: [0, 1500, 3000, 4500],
  mid: [0, 2000, 4000, 6000],
  top: [0, 2500, 5000, 7500],
};
const RETAIL_BONUS2_TABLE = {
  jun: [[70, 79, 1500], [80, 89, 3500], [90, 99, 5500], [100, 109, 7500], [110, 120, 10500]],
  mid: [[80, 89, 3500], [90, 99, 6500], [100, 109, 10500], [110, 120, 15000]],
  top: [[80, 89, 3000], [90, 99, 6000], [100, 109, 10000], [110, 120, 18000]],
};
const RETAIL_BONUS2_AT_121 = { jun: 14500, mid: 23000, top: 30500 };

function retailBonus2ForGrade(grade, pct, plan, fact) {
  const g = RETAIL_GRADE_BASE[grade] ? grade : 'jun';
  // % виконання беремо так, як його бачить РОП на екрані (1 знак після коми):
  // 120,99% на екрані = 121,0% → шкала «121%+» (РОП, 14.12.2026)
  pct = Math.round((parseFloat(pct) || 0) * 10) / 10;
  if (pct >= 121) {
    const base121 = RETAIL_BONUS2_AT_121[g] || 0;
    const threshold = 1.21 * plan;
    const excess = Math.max(0, fact - threshold);
    return Math.round((base121 + excess * 0.04) * 100) / 100;
  }
  const tiers = RETAIL_BONUS2_TABLE[g] || [];
  // межі без «дірок»: 79.5% належить до діапазону 70–79, 89.5% — до 80–89 тощо (до 121%)
  for (const [lo, hi, amt] of tiers) {
    if (pct >= lo && pct < hi + 1) return amt;
  }
  return 0;
}

// Оплата днів навчання у новій схемі роздробу: 100 грн за день зі статусом 'навч' (РОП, 13.11.2026)
const RETAIL_V2_PAY_TRAIN_DAYS = true;
function computeRetailV2Salary(salRow, workedGraph, opts) {
  const s = salRow || {};
  const o = opts || {};
  const targetDays = 22;
  const worked = workedGraph != null ? workedGraph : (parseInt(s.worked_days) || 0);
  const overtimeDays = Math.max(0, worked - targetDays);
  const overtimeBonus = overtimeDays * OVERTIME_DAY_BONUS;

  const avgCheckOk = !!s.avg_check_ok;
  const callsOk = !!s.calls_ok;
  const approvalOk = !!s.approval_ok;
  const indicatorsCount = (avgCheckOk ? 1 : 0) + (callsOk ? 1 : 0) + (approvalOk ? 1 : 0);

  const planFull = parseFloat(s.plan_amount) || 0;
  let plan = planFull;
  const fact = parseFloat(s.fact_amount) || 0;
  let pct = plan > 0 ? (fact / plan * 100) : 0;

  const curYm = o.curYm || '';
  const useGradeScheme = curYm >= RZPK_RETAIL_GRADE_CUTOVER_YM;
  const isFirstMonth = !!o.isFirstMonth;

  let base, bonus1, bonus2, schemeLabel, grade;

  if (!useGradeScheme) {
    // стара формула — чинна до жовтня 2026, без змін
    base = worked >= targetDays ? 20000 : Math.round(20000 * worked / targetDays);
    bonus1 = (avgCheckOk ? 2000 : 0) + (callsOk ? 2000 : 0) + (approvalOk ? 2000 : 0);
    let b2 = 0;
    if (pct >= 121) b2 = 10000;
    else if (pct >= 110) b2 = 5000;
    else if (pct >= 100) b2 = 5000;
    else if (pct >= 90) b2 = 4000;
    else if (pct >= 80) b2 = 4000;
    bonus2 = b2;
    schemeLabel = 'retail_v2_legacy';
    grade = null;
  } else if (isFirstMonth) {
    // 1-й місяць роботи — фіксована ставка 20000, без грейду;
    // показники/план рахуємо за найнижчою (Джун) шкалою — спрощений період адаптації
    // Ставка новачка 20 000; якщо йому поставили Топ — 25 000 (РОП, 01.12.2026)
    const newcomerBase = o.level === 'top' ? 25000 : 20000;
    base = worked >= targetDays ? newcomerBase : Math.round(newcomerBase * worked / targetDays);
    grade = ['jun','mid','top'].includes(o.level) ? o.level : 'jun';
    // Неповний 1-й місяць (док. розд. 8): план і обидва бонуси — пропорційно
    // змінам: сума ÷ 22 × відпрацьовані зміни; % виконання — від перерахованого плану.
    const prorate = Math.min(1, worked / targetDays);
    // Індивідуальний план новачка вводиться вже на його фактичні дні — не зменшуємо вдруге.
    // Вінниця: план вносять на 22 дні — перераховуємо на відпрацьовані (план ÷ 22 × дні).
    // Дніпро: план новачка вже на його фактичні дні — вдруге не зменшуємо.
    plan = o.prorateNewcomerPlan ? Math.round(planFull * prorate) : planFull;
    pct = plan > 0 ? (fact / plan * 100) : 0;
    // бонус 1 і бонус 2 новачка — за його власним грейдом (РОП, 12.12.2026); ставка 20 000 (Топ — 25 000)
    // Вінниця: бонус 2 (за план) не зменшуємо за днями — план уже перерахований на дні; бонус 1 — пропорційно дням
    const bonusK = prorate;   // обидва бонуси новачка — пропорційно відпрацьованим дням (док. розд. 8)
    // бонус 1 новачка — за його власним грейдом (Джун 1500 / Мідл 2000 / Топ 2500 за показник)
    const g1 = ['jun','mid','top'].includes(o.level) ? o.level : 'jun';
    bonus1 = Math.round((RETAIL_BONUS1_TABLE[g1][indicatorsCount] || 0) * prorate * 100) / 100;   // бонус 1 — пропорційно дням
    // бонус 2 (за план) — теж за власним грейдом новачка (РОП, 12.12.2026); раніше була шкала Джун
    bonus2 = Math.round(retailBonus2ForGrade(g1, pct, plan, fact) * bonusK * 100) / 100;
    schemeLabel = 'retail_v2_newcomer';
  } else {
    grade = ['jun', 'mid', 'top'].includes(o.level) ? o.level : 'jun';
    const gradeBase = RETAIL_GRADE_BASE[grade];
    base = worked >= targetDays ? gradeBase : Math.round(gradeBase * worked / targetDays);
    bonus1 = RETAIL_BONUS1_TABLE[grade][indicatorsCount] || 0;
    bonus2 = retailBonus2ForGrade(grade, pct, plan, fact);
    schemeLabel = 'retail_v2_grade';
  }

  const returnsPct = parseFloat(s.returns_pct) || 0;
  const retExcess = Math.max(0, returnsPct - 6);
  let returnPenalty;
  if (!useGradeScheme) {
    const overage = fact * retExcess / 100;
    returnPenalty = Math.round(overage * 0.015 * 100) / 100;
  } else {
    returnPenalty = Math.round((bonus1 + bonus2) * retExcess / 100 * 100) / 100;
  }

  // «Доплата старш. мен.» у картці зберігається як senior_bonus — теж входить у ручну доплату
  const bonusManual = (parseFloat(s.bonus_manual) || 0) + (parseFloat(s.senior_bonus) || 0);
  const manualPenalty = parseFloat(s.penalty) || 0;

  // Дні навчання (статус 'навч'): НЕ зміни менеджера, оплачуються окремо по TRAIN_DAY_PAY
  // за кожен день (з жовтня 2026, нова схема).
  const trainDays = (RETAIL_V2_PAY_TRAIN_DAYS && useGradeScheme) ? (parseInt(o.trainDays) || 0) : 0;
  const trainPay = trainDays * TRAIN_DAY_PAY;

  const total = base + bonus1 + bonus2 - returnPenalty - manualPenalty + bonusManual + overtimeBonus + trainPay;

  let payout1 = Math.round(base / 2);
  if (payout1 > total) payout1 = Math.max(0, total);
  const payout2 = Math.max(0, total - payout1);

  return {
    scheme_type: schemeLabel, grade, base_rate: base, worked_days: worked, target_days: targetDays,
    overtime_days: overtimeDays, overtime_bonus: overtimeBonus,
    train_days: trainDays, train_pay: trainPay,
    avg_check_ok: avgCheckOk, calls_ok: callsOk, approval_ok: approvalOk, indicators_count: indicatorsCount, bonus1,
    plan, fact, pct: Math.round(pct * 10) / 10, bonus2,
    returns_pct: returnsPct, return_penalty: returnPenalty,
    bonus_manual: bonusManual, penalty: manualPenalty,
    total, payout1, payout2, pay_schedule: 'sales',
    advance: payout1, remainder: payout2,
  };
}

// ── Тімлід роздрібу (з вересня 2026) ──
function computeTeamleadRetailSalary(row, workedGraph) {
  const r = row || {};
  const worked = workedGraph != null ? workedGraph : 22;
  // Тімлід роздробу: ставка завжди повна 30 000 (пн–пт), без пропорції за днями
  const base = 30000;
  const planTarget = parseFloat(r.plan_target) || 0;
  const planFact = parseFloat(r.plan_fact) || 0;
  const pct = planTarget > 0 ? (planFact / planTarget * 100) : 0;
  let rate = 0;
  if (pct >= 105) rate = 0.25;
  else if (pct >= 90) rate = 0.20;
  else if (pct >= 80) rate = 0.10;
  const bonus = planFact * rate / 100;
  const bonusManual = parseFloat(r.bonus_manual) || 0;
  const penalty = parseFloat(r.penalty) || 0;
  const total = base + bonus + bonusManual - penalty;
  let payout1 = Math.round(base / 2);
  if (payout1 > total) payout1 = Math.max(0, total);
  const payout2 = Math.max(0, total - payout1);
  return {
    scheme_type: 'teamlead_retail', base_rate: base, worked_days: worked,
    plan_target: planTarget, plan_fact: planFact, plan_pct: Math.round(pct * 10) / 10,
    bonus_rate: rate, bonus, bonus_manual: bonusManual, penalty,
    total, payout1, payout2, pay_schedule: 'sales', advance: payout1, remainder: payout2,
  };
}

// ── Тімлід малого опту і реселерів (з вересня 2026) ──
function computeTeamleadMoSalary(row, workedGraph) {
  const r = row || {};
  const worked = workedGraph != null ? workedGraph : 22;
  // Тімлід МО/Ресейл: ставка завжди повна 35 000 (пн–пт), без пропорції за днями
  const base = 35000;
  const cnt = parseInt(r.returned_clients) || 0;
  let bonus = 0;
  if (cnt >= 35) bonus = 12500;
  else if (cnt >= 30) bonus = 10000;
  else if (cnt >= 25) bonus = 7500;
  else if (cnt >= 20) bonus = 5000;
  else if (cnt >= 15) bonus = 3000;
  const bonusManual = parseFloat(r.bonus_manual) || 0;
  const penalty = parseFloat(r.penalty) || 0;
  // доплата за переробіток (з вересня 2026): +1000 грн за кожен день понад 22
  const overtimeDays = Math.max(0, worked - 22);
  const overtimeBonus = overtimeDays * OVERTIME_DAY_BONUS_WHOLESALE;
  // 5% від особистого обороту (з жовтня 2026) — виплачується на 1-ше
  const ownTurnover = parseFloat(r.own_turnover) || 0;
  const ownBonus = Math.round(ownTurnover * 0.05);
  const total = base + bonus + bonusManual - penalty + overtimeBonus + ownBonus;
  let payout1 = Math.round(base / 2) + ownBonus;
  if (payout1 > total) payout1 = Math.max(0, total);
  const payout2 = Math.max(0, total - payout1);
  return {
    scheme_type: 'teamlead_mo', base_rate: base, worked_days: worked,
    returned_clients: cnt, bonus, bonus_manual: bonusManual, penalty,
    overtime_days: overtimeDays, overtime_bonus: overtimeBonus,
    own_turnover: ownTurnover, own_bonus: ownBonus,
    total, payout1, payout2, pay_schedule: 'sales', advance: payout1, remainder: payout2,
  };
}

// ── Менеджер "Малий опт" (з вересня 2026) ──
function computeMoManagerSalary(row, workedGraph) {
  const r = row || {};
  const worked = workedGraph != null ? workedGraph : 22;
  const base = worked >= 22 ? 25000 : Math.round(25000 * worked / 22);
  const marginAmt = parseFloat(r.margin_amount) || 0;
  const marginPct = parseFloat(r.margin_pct) || 0;
  const disciplineOk = r.discipline_ok !== false;
  const gateMargin = marginPct >= 50;
  let marginBonusPct = 0;
  if (marginPct >= 65) marginBonusPct = 11;
  else if (marginPct >= 60) marginBonusPct = 8.5;
  else if (marginPct >= 50) marginBonusPct = 6.5;
  const marginBonus = (gateMargin && disciplineOk) ? marginAmt * marginBonusPct / 100 : 0;

  const newClients = parseInt(r.new_clients_count) || 0;
  let perClient = 0;
  if (newClients >= 6) perClient = 900;
  else if (newClients >= 3) perClient = 700;
  else if (newClients >= 1) perClient = 500;
  const clientBonus = (gateMargin && disciplineOk) ? newClients * perClient : 0;

  const bonusManual = parseFloat(r.bonus_manual) || 0;
  const penalty = parseFloat(r.penalty) || 0;
  // доплата за переробіток (з вересня 2026): +1000 грн за кожен день понад 22
  const overtimeDays = Math.max(0, worked - 22);
  const overtimeBonus = overtimeDays * OVERTIME_DAY_BONUS_WHOLESALE;
  const total = base + marginBonus + clientBonus + bonusManual - penalty + overtimeBonus;
  let payout1 = Math.round(base / 2);
  if (payout1 > total) payout1 = Math.max(0, total);
  const payout2 = Math.max(0, total - payout1);
  return {
    scheme_type: 'mo_manager', base_rate: base, worked_days: worked,
    margin_amount: marginAmt, margin_pct: marginPct, margin_bonus_pct: marginBonusPct, margin_bonus: marginBonus,
    gate_margin: gateMargin, discipline_ok: disciplineOk,
    new_clients_count: newClients, per_client: perClient, client_bonus: clientBonus,
    overtime_days: overtimeDays, overtime_bonus: overtimeBonus,
    bonus_manual: bonusManual, penalty, total, payout1, payout2,
    pay_schedule: 'sales', advance: payout1, remainder: payout2,
  };
}

// ── Менеджер "B2B / Реселери" (з вересня 2026) ──
function computeB2bManagerSalary(row, workedGraph) {
  const r = row || {};
  const worked = workedGraph != null ? workedGraph : 22;
  const base = worked >= 22 ? 25000 : Math.round(25000 * worked / 22);
  const marginAmt = parseFloat(r.margin_amount) || 0;
  const marginPct = parseFloat(r.margin_pct) || 0;
  const disciplineOk = r.discipline_ok !== false;
  const gateMargin = marginPct >= 35;
  let marginBonusPct = 0;
  if (marginPct >= 55) marginBonusPct = 12;
  else if (marginPct >= 45) marginBonusPct = 9;
  else if (marginPct >= 35) marginBonusPct = 6;
  const marginBonus = (gateMargin && disciplineOk) ? marginAmt * marginBonusPct / 100 : 0;

  const turnover = parseFloat(r.reseller_turnover) || 0;
  let turnoverBonus = 0;
  if (turnover >= 1000000) turnoverBonus = 12000;
  else if (turnover >= 300000) turnoverBonus = 6000;
  turnoverBonus = (gateMargin && disciplineOk) ? turnoverBonus : 0;

  const newRes = parseInt(r.new_resellers_count) || 0;
  let perRes = 0;
  if (newRes >= 6) perRes = 3600;
  else if (newRes >= 3) perRes = 2800;
  else if (newRes >= 1) perRes = 2000;
  const resBonus = (gateMargin && disciplineOk) ? newRes * perRes : 0;

  const bonusManual = parseFloat(r.bonus_manual) || 0;
  const penalty = parseFloat(r.penalty) || 0;
  // доплата за переробіток (з вересня 2026): +1000 грн за кожен день понад 22
  const overtimeDays = Math.max(0, worked - 22);
  const overtimeBonus = overtimeDays * OVERTIME_DAY_BONUS_WHOLESALE;
  const total = base + marginBonus + turnoverBonus + resBonus + bonusManual - penalty + overtimeBonus;
  let payout1 = Math.round(base / 2);
  if (payout1 > total) payout1 = Math.max(0, total);
  const payout2 = Math.max(0, total - payout1);
  return {
    scheme_type: 'b2b_manager', base_rate: base, worked_days: worked,
    margin_amount: marginAmt, margin_pct: marginPct, margin_bonus_pct: marginBonusPct, margin_bonus: marginBonus,
    gate_margin: gateMargin, discipline_ok: disciplineOk,
    reseller_turnover: turnover, turnover_bonus: turnoverBonus,
    new_resellers_count: newRes, per_reseller: perRes, reseller_bonus: resBonus,
    overtime_days: overtimeDays, overtime_bonus: overtimeBonus,
    bonus_manual: bonusManual, penalty, total, payout1, payout2,
    pay_schedule: 'sales', advance: payout1, remainder: payout2,
  };
}

// ── Лінійні керівники (тімліди/РОП): ставка — на 1-ше і 15-те, ВСІ допки окремо ──
// payout1 = половина ставки, payout2 = друга половина, bonus_extra = усе, що понад ставку
// (бонуси, %, переробка, корегування); total не змінюється.
function splitLeaderPay(obj, base) {
  const b = Math.round((parseFloat(base) || 0) * 100) / 100;
  const total = parseFloat(obj.total) || 0;
  const p1 = Math.min(Math.round(b / 2 * 100) / 100, Math.max(0, total));
  const rateTotal = Math.max(0, Math.min(b, total));
  obj.payout1 = p1;
  obj.payout2 = Math.max(0, Math.round((rateTotal - p1) * 100) / 100);
  obj.bonus_extra = Math.max(0, Math.round((total - b) * 100) / 100);
  obj.leader_base = b;
  obj.advance = obj.payout1; obj.remainder = obj.payout2;
}

// ── Константи виплат ─────────────────────────────────────────
const NEW_DAY_BASE      = 20000;  // базова ставка новачка (продажі і відмови) для розрахунку авансу: ставка дня = 20000/22 (з 01.12.2026; було 15000)
const SALES_ADVANCE     = 7000;   // фікс аванс продажів для «старих» (виплата 1)
const ORDER_ADVANCE     = 5000;   // фікс аванс відмов для «старих» (виплата 1)
const TRAIN_DAY_PAY     = 100;    // оплата за день навчання (статус 'навч')

// ── Гарячі продажі (hot): своя схема ──────────────────────────
const HOT_RATE_CALLS    = 350;   // ставка за зміну (дзвінки, база 10-17 = 7 год)
const HOT_RATE_INSTA    = 450;   // ставка за зміну (Інста/директ, 10-21)
const HOT_HOUR_EXTRA    = 50;    // +50 за кожну годину понад 7
const HOT_BASE_HOURS    = 7;     // базова зміна дзвінків
const HOT_PCT_OFFICE    = 0.02;  // ОФІС 1,3,4,5 — звичайні гарячі
const HOT_PCT_PASTA     = 0.02;  // Паста
// ── Менеджер ІІ-прозвону та проблемних посилок (Даніелла) — з листопада 2026 ──
// Дохід = 25 000 × (відпрацьовані зміни / 22) + фікс 2 500 (повністю) + 3,5 × N
// (N — прийняті й нескасовані замовлення, вносяться окремо за 1-14 і 15-кінець)
const AI_CALLER_BASE      = 25000;
const AI_CALLER_NORM      = 22;
const AI_CALLER_FIX       = 2500;
const AI_CALLER_PER_ORDER = 7;        // менеджер ІІ-прозвону (Даніелла): 7 грн за замовлення (РОП, 15.12.2026)
const OPS_PER_ORDER = 3.5;           // операційний менеджер: 3,5 грн за замовлення
const AI_CALLER_FROM_YM   = '2026-11';
// ── Операційний менеджер (Луценко Аліна) — з грудня 2026 ──
// Дохід = 909 × відпрацьовані зміни + 3,5 × N + командна премія (0/1000/2500/4000),
// премія вноситься вручну за місяць і при неповному місяці × зміни/22 (макс. 22)
const OPS_RATE_SHIFT = 909;
const OPS_NORM       = 22;
const OPS_FROM_YM    = '2026-12';
const OPS_BONUS_TIERS = [0, 1000, 2500, 4000];
const HOT_PCT_AI      = 0.015; // ШІ виплата — замовлення по ШІ, 1,5%
const HOT_PCT_OFFICE2   = 0.05;  // ОФІС 2 — відмови + недзвін 2
const HOT_PCT_ACTION_HI = 0.025; // Акція 230, СРЧ >= 1000
const HOT_PCT_ACTION_LO = 0.02;  // Акція 230, СРЧ < 1000
const HOT_SRCH_LIMIT    = 1000;  // поріг СРЧ для підвищеного %
const HOT_PCT_BIG       = 0.02;  // великі акції (998 / 975 / 1149) — по 2%
const HOT_PASTA_OFF_FROM_YM = '2026-11'; // з листопада 2026 паста 2% більше не нараховується
// години робочих статусів (для підрахунку понаднормових)
const STATUS_HOURS = {'10-18':8,'11-18':7,'10-17':7,'9:30-17:30':8,'9-17':8,'9-18':9,
  '9-19':10,'9-19:30':10.5,'10-19':9,'10-19 гаряча':9,'8:30-16:30':8,'удаленка':8,'запізн':7,'відробіт':8};

async function getSheetsClient(){
  if (!google) throw new Error('googleapis не встановлено (додайте у package.json dependencies)');
  const auth = new google.auth.GoogleAuth({
    credentials: SERVICE_ACCOUNT,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

const app  = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

app.use(cors());
app.use(express.json({ limit: '2mb' }));

async function q(sql, params = []) {
  const { rows } = await pool.query(sql, params);
  return rows;
}

// особистий оборот тімліда МО/Ресейл (5% з жовтня 2026, виплата на 1-ше)
pool.query(`ALTER TABLE teamlead_mo_salary ADD COLUMN IF NOT EXISTS own_turnover NUMERIC DEFAULT 0`)
  .catch(e => console.error('own_turnover migration:', e.message));

// ═══════════════════════════════════════════════════════════
// АВТОРИЗАЦІЯ ТА ПРАВА ДОСТУПУ
// ═══════════════════════════════════════════════════════════
const crypto = require('crypto');
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex');

// Отримати користувача за токеном (Authorization: Bearer <token>)
async function getUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const rows = await q(
    `SELECT u.* FROM app_sessions s
     JOIN app_users u ON u.id = s.user_id
     WHERE s.token = $1 AND s.expires_at > NOW() AND u.is_active = true`, [token]);
  if (!rows.length) return null;
  const u = rows[0];
  u.depts = u.dept_codes ? u.dept_codes.split(',').map(x => x.trim()).filter(Boolean) : null;
  // restrictedDepts — коди "закритих" відділів (departments.restricted=true),
  // які саме ЦЕЙ користувач МОЖЕ бачити в графіку (напр. філія Вінниця).
  // Порожньо/NULL = не бачить жодного закритого відділу (типовий випадок).
  // На відміну від depts (dept_codes) — це не про доступ до ЗП, а про те,
  // чи взагалі показувати відділ у графіку/списку співробітників.
  u.restrictedDepts = u.restricted_dept_codes
    ? u.restricted_dept_codes.split(',').map(x => x.trim()).filter(Boolean)
    : [];
  // vinnitsaOnly — акаунти, що належать самій філії Вінниця: бачать ЛИШЕ
  // свої (restricted) відділи і НІКОЛИ звичайні відділи Дніпра. Симетрично
  // до restrictedDepts (Дніпро-керівництво -> бачить ще й Вінницю), тут —
  // Вінниця -> не бачить нічого, крім Вінниці.
  u.vinnitsaOnly = !!u.vinnitsa_only;
  return u;
}

// Чи бачить користувач цей КОД відділу в графіку (не в ЗП — це canDept).
// Звичайні (не позначені restricted) відділи бачать усі авторизовані —
// так було завжди. Позначені restricted (напр. філія Вінниця) бачить лише
// той, у кого код відділу є в restrictedDepts. Акаунти самої філії
// (vinnitsaOnly=true) — виняток: бачать ТІЛЬКИ свої restricted-відділи і
// НІЧОГО зі звичайних (Дніпро) відділів.
function canSeeDept(user, deptCode, restrictedSet) {
  const isRestricted = restrictedSet.has(deptCode);
  if (user && user.vinnitsaOnly) {
    return isRestricted && !!(user.restrictedDepts && user.restrictedDepts.includes(deptCode));
  }
  if (!isRestricted) return true;
  return !!(user && user.restrictedDepts && user.restrictedDepts.includes(deptCode));
}

// Коди відділів, позначених "закритими" (departments.restricted=true).
// Якщо колонку restricted ще не додано в БД (міграція не виконана) —
// падаємо в порожню множину, тобто нічого не приховуємо (як і було).
async function getRestrictedDeptCodes() {
  try {
    const rows = await q(`SELECT code FROM departments WHERE restricted = true`);
    const set = new Set(rows.map(r => r.code));
    restrictedDeptCodesCache = set;
    return set;
  } catch (e) { return new Set(); }
}

// Прибирає з відповіді рядки ЗАКРИТИХ відділів (restricted), яких цей користувач
// не має права бачити. Для відкритих відділів нічого не міняє. Працює і без
// входу (тоді закриті рядки просто ховаються) — для старих відкритих ендпоінтів.
async function hideRestrictedRows(req, rows, codeField = 'dept_code') {
  const rs = await getRestrictedDeptCodes();
  if (!rs.size) return rows;
  const u = req.user || await getUser(req);
  return rows.filter(r => !rs.has(r[codeField]) || canSeeDept(u, r[codeField], rs));
}

// middleware: вимагає входу
async function requireAuth(req, res, next) {
  const u = await getUser(req);
  if (!u) return res.status(401).json({ error: 'Потрібен вхід' });
  req.user = u;
  next();
}

// middleware: вимагає доступ до Фінансів
async function requireFinance(req, res, next) {
  const u = await getUser(req);
  if (!u) return res.status(401).json({ error: 'Потрібен вхід' });
  if (!u.can_finance) return res.status(403).json({ error: 'Немає доступу до фінансів' });
  req.user = u;
  next();
}

// Чи має користувач доступ до ЗП цього відділу.
// ВАЖЛИВО: графіки доступні ВСІМ авторизованим — dept_codes обмежує лише ЗП.
function canDept(user, code, restrictedSet) {
  if (!user) return false;
  if (!user.can_salary) return false;    // немає права на ЗП взагалі
  // ізоляція філії Вінниця — та сама логіка, що й canSeeDept (графік),
  // але для доступу до ЗП. restrictedSet передається викликами, де він
  // уже під рукою; якщо ні — підвантажуємо через кеш нижче.
  const rs = restrictedSet || restrictedDeptCodesCache || new Set();
  const isRestricted = rs.has(code);
  if (user.vinnitsaOnly) {
    if (!isRestricted) return false;
    return !!(user.restrictedDepts && user.restrictedDepts.includes(code));
  }
  if (isRestricted) {
    return !!(user.restrictedDepts && user.restrictedDepts.includes(code));
  }
  if (!user.depts) return true;          // null = всі (не-restricted) відділи
  return user.depts.includes(code);
}

// Ефективний відділ співробітника на кінець місяця calc_year/calc_month —
// та сама логіка, що в GET /api/employees (dept_transfer_date/prev_department_id):
// до дати переведення людина належить СТАРОМУ відділу. Потрібно для перевірки
// прав на ЗП за минулий місяць — інакше керівник старого відділу не може
// редагувати дані за період, коли людина ще була в нього (після переведення
// канонічний e.department_id вже вказує на новий відділ).
async function effectiveDeptCode(employeeId, calcYear, calcMonth) {
  const y = parseInt(calcYear), m = parseInt(calcMonth);
  const refEnd = (y && m)
    ? new Date(y, m, 0).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const rows = await q(
    `SELECT (CASE WHEN e.dept_transfer_date IS NOT NULL AND $2 < e.dept_transfer_date
                  THEN COALESCE(pd.code, d.code) ELSE d.code END) AS code
     FROM employees e
     JOIN departments d ON d.id = e.department_id
     LEFT JOIN departments pd ON pd.id = e.prev_department_id
     WHERE e.id = $1`, [employeeId, refEnd]);
  return rows.length ? rows[0].code : null;
}

// Простий синхронний кеш restricted-кодів для canDept у місцях, де немає
// можливості зробити await перед викликом (рідкісні синхронні шляхи).
// Оновлюється при кожному getRestrictedDeptCodes(); порожній до першого
// виклику — тоді canDept поводиться як раніше (нічого не приховує зайво,
// бо isRestricted буде false для всіх кодів, доки кеш не наповниться).
let restrictedDeptCodesCache = new Set();

// ── ВХІД ──
app.post('/api/login', async (req, res) => {
  try {
    const { login, password } = req.body;
    if (!login || !password) return res.status(400).json({ error: 'Вкажіть логін і пароль' });
    const rows = await q(
      `SELECT * FROM app_users WHERE lower(login)=lower($1) AND is_active=true`, [login]);
    if (!rows.length || rows[0].pass_hash !== sha256(password))
      return res.status(401).json({ error: 'Невірний логін або пароль' });
    const u = rows[0];
    const token = newToken();
    await q(`INSERT INTO app_sessions (token, user_id, expires_at)
             VALUES ($1,$2, NOW() + INTERVAL '30 days')`, [token, u.id]);
    await q(`UPDATE app_users SET last_login=NOW() WHERE id=$1`, [u.id]);
    res.json({
      token,
      user: {
        id: u.id, full_name: u.full_name, role: u.role,
        dept_codes: u.dept_codes ? u.dept_codes.split(',').map(x=>x.trim()) : null,
        can_finance: u.can_finance, can_salary: u.can_salary,
        only_employee_id: u.only_employee_id,
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ХТО Я ──
app.get('/api/me', async (req, res) => {
  const u = await getUser(req);
  if (!u) return res.status(401).json({ error: 'Потрібен вхід' });
  res.json({
    id: u.id, full_name: u.full_name, role: u.role,
    dept_codes: u.depts, can_finance: u.can_finance,
    can_salary: u.can_salary, only_employee_id: u.only_employee_id,
  });
});

// ── ВИХІД ──
app.post('/api/logout', async (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (token) await q(`DELETE FROM app_sessions WHERE token=$1`, [token]);
  res.json({ ok: true });
});

// ── ЗМІНА ВЛАСНОГО ПАРОЛЯ (будь-який користувач) ──
app.post('/api/change-password', async (req, res) => {
  try {
    const u = await getUser(req);
    if (!u) return res.status(401).json({ error: 'Потрібен вхід' });
    const { old_password, new_password } = req.body;
    if (!new_password || String(new_password).length < 5)
      return res.status(400).json({ error: 'Новий пароль — мінімум 5 символів' });
    if (u.pass_hash !== sha256(old_password))
      return res.status(403).json({ error: 'Невірний поточний пароль' });
    await q(`UPDATE app_users SET pass_hash=$1 WHERE id=$2`, [sha256(new_password), u.id]);
    // всі інші сесії цього користувача — вийти
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    await q(`DELETE FROM app_sessions WHERE user_id=$1 AND token<>$2`, [u.id, token]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── КЕРУВАННЯ КОРИСТУВАЧАМИ (тільки owner) ──
app.get('/api/users', async (req, res) => {
  try {
    const u = await getUser(req);
    if (!u || u.role !== 'owner') return res.status(403).json({ error: 'Тільки для власника' });
    res.json(await q(`SELECT id, login, full_name, role, dept_codes, can_finance, can_salary,
                             only_employee_id, is_active, last_login,
                             restricted_dept_codes, vinnitsa_only FROM app_users ORDER BY id`));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/users', async (req, res) => {
  try {
    const u = await getUser(req);
    if (!u || u.role !== 'owner') return res.status(403).json({ error: 'Тільки для власника' });
    const { login, password, full_name, role, dept_codes, can_finance, can_salary, only_employee_id,
            restricted_dept_codes, vinnitsa_only } = req.body;
    const rows = await q(
      `INSERT INTO app_users (login, pass_hash, full_name, role, dept_codes, can_finance, can_salary, only_employee_id,
                               restricted_dept_codes, vinnitsa_only)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, login, full_name, role`,
      [login, sha256(password), full_name, role || 'schedule', dept_codes || null,
       !!can_finance, !!can_salary, only_employee_id || null,
       restricted_dept_codes || null, !!vinnitsa_only]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    const u = await getUser(req);
    if (!u || u.role !== 'owner') return res.status(403).json({ error: 'Тільки для власника' });
    if (parseInt(req.params.id) === u.id) return res.status(400).json({ error: 'Не можна видалити себе' });
    await q(`DELETE FROM app_users WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/users/:id', async (req, res) => {
  try {
    const u = await getUser(req);
    if (!u || u.role !== 'owner') return res.status(403).json({ error: 'Тільки для власника' });
    const { password, full_name, role, dept_codes, can_finance, can_salary, only_employee_id, is_active,
            restricted_dept_codes, vinnitsa_only } = req.body;
    if (password) await q(`UPDATE app_users SET pass_hash=$1 WHERE id=$2`, [sha256(password), req.params.id]);
    const rows = await q(
      `UPDATE app_users SET
         full_name=COALESCE($1,full_name), role=COALESCE($2,role),
         dept_codes=$3, can_finance=COALESCE($4,can_finance),
         can_salary=COALESCE($5,can_salary), only_employee_id=$6,
         is_active=COALESCE($7,is_active),
         restricted_dept_codes=$9, vinnitsa_only=COALESCE($10,vinnitsa_only)
       WHERE id=$8 RETURNING id, login, full_name, role, dept_codes, can_finance, can_salary, is_active,
                              restricted_dept_codes, vinnitsa_only`,
      [full_name, role, dept_codes || null, can_finance, can_salary,
       only_employee_id || null, is_active, req.params.id,
       restricted_dept_codes || null, typeof vinnitsa_only === 'boolean' ? vinnitsa_only : null]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/health', (_, res) => res.json({ ok: true }));

// ── DEPARTMENTS ──────────────────────────────────────────────
app.get('/api/departments', requireAuth, async (req, res) => {
  try {
    // sort_order — необов'язкова колонка (для ручного порядку вкладок,
    // напр. філія Вінниця); якщо міграція ще не виконана — падаємо назад
    // на звичайний ORDER BY id, як і раніше.
    let rows;
    try {
      rows = await q(`SELECT * FROM departments
                        WHERE COALESCE(is_active, true) = true
                        ORDER BY COALESCE(sort_order, id)`);
    } catch (e) {
      rows = await q(`SELECT * FROM departments
                        WHERE COALESCE(is_active, true) = true
                        ORDER BY id`);
    }
    const restricted = await getRestrictedDeptCodes();
    res.json(rows.filter(r => canSeeDept(req.user, r.code, restricted)));
  }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// всі відділи, включно з архівними (для звітів за минулі місяці)
app.get('/api/departments/all', requireAuth, async (req, res) => {
  try {
    let rows;
    try {
      rows = await q('SELECT * FROM departments ORDER BY COALESCE(sort_order, id)');
    } catch (e) {
      rows = await q('SELECT * FROM departments ORDER BY id');
    }
    const restricted = await getRestrictedDeptCodes();
    res.json(rows.filter(r => canSeeDept(req.user, r.code, restricted)));
  }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── EMPLOYEES ────────────────────────────────────────────────
app.get('/api/employees', requireAuth, async (req, res) => {
  try {
    const { dept, include_month } = req.query;
    // Дата, відносно якої визначаємо "ефективний" відділ (для людей з
    // dept_transfer_date — до цієї дати показуємо у СТАРОМУ відділі
    // (prev_department_id/prev_team), з цієї дати — у поточному).
    // Без include_month — орієнтуємось на сьогодні (звичайний перегляд).
    let refEnd;
    if (include_month) {
      const [iy0, im0] = include_month.split('-').map(Number);
      refEnd = new Date(iy0, im0, 0).toISOString().slice(0,10);
    } else {
      refEnd = new Date().toISOString().slice(0,10);
    }
    const effDeptCode = `(CASE WHEN e.dept_transfer_date IS NOT NULL AND $1 < e.dept_transfer_date THEN pd.code ELSE d.code END)`;
    // fired_date — останній день зі статусом '-' (звільнення)
    let sql = `SELECT e.*,
                      ${effDeptCode} AS dept_code,
                      (CASE WHEN e.dept_transfer_date IS NOT NULL AND $1 < e.dept_transfer_date THEN pd.name ELSE d.name END) AS dept_name,
                      (CASE WHEN e.dept_transfer_date IS NOT NULL AND $1 < e.dept_transfer_date THEN e.prev_team ELSE e.team END) AS team,
                      (SELECT MAX(se.entry_date) FROM schedule_entries se
                       WHERE se.employee_id = e.id AND se.status = '-') AS fired_date
               FROM employees e
               JOIN departments d ON d.id = e.department_id
               LEFT JOIN departments pd ON pd.id = e.prev_department_id
               WHERE 1=1`;
    const params = [refEnd];
    if (include_month) {
      const [iy, im] = include_month.split('-').map(Number);
      const mStart = `${iy}-${String(im).padStart(2,'0')}-01`;
      const mEnd = refEnd;
      params.push(mStart, mEnd);
      sql += ` AND (e.is_active = true OR EXISTS (
        SELECT 1 FROM schedule_entries se2
        WHERE se2.employee_id = e.id AND se2.entry_date BETWEEN $${params.length-1} AND $${params.length}
            AND se2.status IS NOT NULL AND se2.status NOT IN ('', '-', 'звіл.', 'звіл', 'вих')
        ))`;
    } else {
      sql += ` AND e.is_active = true`;
    }
    if (dept) { sql += ` AND ${effDeptCode} = $${params.length+1}`; params.push(dept); }
    if (dept) { sql += ` AND d.code = $${params.length+1}`; params.push(dept); }
    sql += ' ORDER BY d.id, COALESCE(e.sort_order, 999999), e.name';
    let rows = await q(sql, params);
    // грейд на ВИБРАНИЙ місяць (історія грейдів), а не лише поточний
    if (include_month && /^\d{4}-\d{2}$/.test(include_month)) {
      try {
        const gl = await q(`SELECT e.id, ${gradeAtSql('$1')} AS lvl FROM employees e`, [include_month]);
        const gm = {}; gl.forEach(g => { gm[g.id] = g.lvl; });
        rows.forEach(r => { if (gm[r.id]) r.level = gm[r.id]; });
      } catch (e) { console.error('grade overlay:', e.message); }
    }
    // звільнений (fired_date) — видимий до місяця звільнення ВКЛЮЧНО,
    // з наступного місяця приховується (навіть якщо is_active ще не
    // перемкнули на false) — та сама логіка, що й у Фінансах
    if (include_month) {
      rows = rows.filter(r => {
        if (!r.fired_date) return true;
        const firedYm = (r.fired_date.toISOString ? r.fired_date.toISOString() : String(r.fired_date)).slice(0, 7);
        return firedYm >= include_month;
      });
    }
    const restricted = await getRestrictedDeptCodes();
    res.json(rows.filter(r => canSeeDept(req.user, r.dept_code, restricted)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET archived employees
app.get('/api/employees/archived', requireAuth, async (req, res) => {
  try {
    const { dept } = req.query;
    let sql = `SELECT e.*, d.name AS dept_name, d.code AS dept_code
               FROM employees e JOIN departments d ON d.id = e.department_id
               WHERE e.is_active = false`;
    const params = [];
    if (dept) { sql += ` AND d.code = $1`; params.push(dept); }
    sql += ' ORDER BY d.id, e.name';
    const rows = await q(sql, params);
    const restricted = await getRestrictedDeptCodes();
    res.json(rows.filter(r => canSeeDept(req.user, r.dept_code, restricted)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/employees', async (req, res) => {
  try {
    const { name, department_id, level, role, team, start_date } = req.body;
    const rows = await q(
      `INSERT INTO employees (name, department_id, level, role, team, start_date)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [name, department_id, level || 'mid', role || 'manager', team || null, start_date || null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/employees/:id', async (req, res) => {
  try {
    const { name, department_id, role, is_active, team, start_date, position } = req.body;
    let level = req.body.level;
    // ── ЗМІНА ГРЕЙДУ: лише з поточного/майбутнього місяця, минулі закриті,
    // тільки з підтвердженням (confirm:true). Пишемо в grade_history.
    if (level !== undefined && level !== null) {
      const cur = await q(`SELECT level FROM employees WHERE id=$1`, [req.params.id]);
      if (!cur.length) return res.status(404).json({ error: 'Співробітника не знайдено' });
      if (cur[0].level === level && !req.body.ym) {
        level = null; // без змін
      } else {
        const realYm = realYmKyiv();
        const ym = /^\d{4}-\d{2}$/.test(req.body.ym || '') ? req.body.ym : realYm;
        // Закріп грейда прибрано: РОП може змінити грейд у будь-який момент місяця,
        // ставка перераховується одразу (без «закритих» місяців і підтверджень).
        const hist = await q(`SELECT 1 FROM grade_history WHERE employee_id=$1 LIMIT 1`, [req.params.id]);
        if (!hist.length) {
          await q(`INSERT INTO grade_history (employee_id, effective_ym, level, set_by) VALUES ($1,'0000-00',$2,'baseline')
                   ON CONFLICT DO NOTHING`, [req.params.id, cur[0].level]);
        }
        // Виправлення МИНУЛОГО (відкритого) місяця не має «протікати» в наступні:
        // фіксуємо грейд наступного місяця таким, яким він був до виправлення.
        if (ym < realYm) {
          const [yy, mm] = ym.split('-').map(Number);
          const nextYm = mm === 12 ? `${yy + 1}-01` : `${yy}-${String(mm + 1).padStart(2, '0')}`;
          const hasNext = await q(`SELECT 1 FROM grade_history WHERE employee_id=$1 AND effective_ym=$2`, [req.params.id, nextYm]);
          if (!hasNext.length) {
            const lv = await q(`SELECT ${gradeAtSql('$2')} AS lvl FROM employees e WHERE e.id=$1`, [req.params.id, nextYm]);
            if (lv.length) {
              await q(`INSERT INTO grade_history (employee_id, effective_ym, level, set_by) VALUES ($1,$2,$3,$4)
                       ON CONFLICT DO NOTHING`, [req.params.id, nextYm, lv[0].lvl, 'auto-keep']);
            }
          }
        }
        await q(`INSERT INTO grade_history (employee_id, effective_ym, level, set_by) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (employee_id, effective_ym) DO UPDATE SET level=$3, set_by=$4, set_at=NOW()`,
                [req.params.id, ym, level, (req.user && (req.user.login || req.user.full_name)) || null]);
        // employees.level = грейд на ПОТОЧНИЙ місяць (для екранів без вибору місяця)
        if (ym !== realYm) level = null;
      }
    }
    const rows = await q(
      `UPDATE employees SET
        name = COALESCE($1, name),
        department_id = COALESCE($2, department_id),
        level = COALESCE($3, level),
        role = COALESCE($4, role),
        is_active = COALESCE($5, is_active),
        team = COALESCE($7, team),
        start_date = COALESCE($8, start_date),
        position = COALESCE($9, position)
       WHERE id = $6 RETURNING *`,
      [name, department_id, level, role, is_active, req.params.id, team || null, start_date || null, position || null]
    );
    // команда старшого менеджера (null = без команди); ключ присутній у тілі → змінюємо
    if (rows[0] && Object.prototype.hasOwnProperty.call(req.body, 'squad_leader_id')) {
      let lid = parseInt(req.body.squad_leader_id);
      if (!lid || lid === parseInt(req.params.id)) lid = null;
      await q(`UPDATE employees SET squad_leader_id=$1 WHERE id=$2`, [lid, req.params.id]);
      rows[0].squad_leader_id = lid;
    }
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── ПОРЯДОК СПІВРОБІТНИКІВ (drag & drop) ──
app.put('/api/employees/reorder', requireAuth, async (req, res) => {
  try {
    const { order } = req.body;   // [{id, sort_order}, ...]
    if (!Array.isArray(order) || !order.length) return res.json({ ok: true, count: 0 });
    for (const it of order) {
      await q(`UPDATE employees SET sort_order=$1 WHERE id=$2`,
              [parseInt(it.sort_order) || 0, parseInt(it.id)]);
    }
    res.json({ ok: true, count: order.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── SCHEDULE ─────────────────────────────────────────────────
app.get('/api/schedule', requireAuth, async (req, res) => {
  try {
    const { year, month, dept } = req.query;
    const y = parseInt(year  || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);
    const restricted = await getRestrictedDeptCodes();
    if (dept && restricted.has(dept) && !canSeeDept(req.user, dept, restricted)) {
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    }
    let sql = `SELECT se.*, e.name AS emp_name, e.level, e.role,
                      d.code AS dept_code, d.name AS dept_name
               FROM schedule_entries se
               JOIN employees e ON e.id = se.employee_id
               JOIN departments d ON d.id = e.department_id
               WHERE se.entry_date BETWEEN $1 AND $2`;
    const params = [start, end];
    if (dept) { sql += ` AND d.code = $3`; params.push(dept); }
    sql += ' ORDER BY d.id, e.name, se.entry_date';
    const rows = await q(sql, params);
    res.json(dept ? rows : rows.filter(r => canSeeDept(req.user, r.dept_code, restricted)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/schedule', requireAuth, async (req, res) => {
  try {
    const { employee_id, entry_date, status, note, updated_by } = req.body;
    // note не передано (зміна лише статусу) → коментар до клітинки ЗБЕРІГАЄТЬСЯ;
    // note передано (навіть порожній) → перезаписуємо/очищаємо
    const noteGiven = note !== undefined;
    const rows = await q(
      `INSERT INTO schedule_entries (employee_id, entry_date, status, note, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (employee_id, entry_date)
       DO UPDATE SET status=$3, note=CASE WHEN $6 THEN $4 ELSE schedule_entries.note END, updated_by=$5, updated_at=NOW() RETURNING *`,
      [employee_id, entry_date, status, note||null, updated_by||null, noteGiven]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// BULK — масове заповнення графіка (одним запитом)
app.put('/api/schedule/bulk', requireAuth, async (req, res) => {
  try {
    const { entries } = req.body;
    if (!Array.isArray(entries) || !entries.length) return res.json({ ok: true, count: 0 });

    const vals = [], params = [];
    entries.forEach((e, i) => {
      const o = i * 4;
      vals.push(`($${o+1},$${o+2},$${o+3},$${o+4},NOW())`);
      params.push(e.employee_id, e.entry_date, e.status, e.note || null);
    });

    await q(
      `INSERT INTO schedule_entries (employee_id, entry_date, status, note, updated_at)
       VALUES ${vals.join(',')}
       ON CONFLICT (employee_id, entry_date)
       DO UPDATE SET status=EXCLUDED.status, note=COALESCE(EXCLUDED.note, schedule_entries.note), updated_at=NOW()`,
      params
    );
    res.json({ ok: true, count: entries.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── REVENUE DETAIL (по менеджеру) ────────────────────────────
app.get('/api/revenue/detail', async (req, res) => {
  try {
    const { year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);
    res.json(await q(
      `SELECT rd.*, e.name AS emp_name, e.level, d.code AS dept_code
       FROM daily_revenue_detail rd
       JOIN employees e ON e.id = rd.employee_id
       JOIN departments d ON d.id = e.department_id
       WHERE rd.revenue_date BETWEEN $1 AND $2
       ORDER BY rd.revenue_date, e.name`,
      [start, end]
    ));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/revenue/detail', async (req, res) => {
  try {
    const { employee_id, revenue_date, amount, note } = req.body;
    const rows = await q(
      `INSERT INTO daily_revenue_detail (employee_id, revenue_date, amount, note, source, updated_at)
       VALUES ($1,$2,$3,$4,'manual',NOW())
       ON CONFLICT (employee_id, revenue_date)
       DO UPDATE SET amount=$3, note=$4, source='manual', updated_at=NOW() RETURNING *`,
      [employee_id, revenue_date, amount, note||null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── REVENUE DEPT (по відділу одною цифрою) ───────────────────
app.get('/api/revenue/dept', async (req, res) => {
  try {
    const { year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);
    res.json(await q(
      `SELECT rd.*, d.code AS dept_code, d.name AS dept_name
       FROM daily_revenue_dept rd JOIN departments d ON d.id = rd.department_id
       WHERE rd.revenue_date BETWEEN $1 AND $2 ORDER BY rd.revenue_date`,
      [start, end]
    ));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/revenue/dept', async (req, res) => {
  try {
    const { department_id, revenue_date, amount, note } = req.body;
    const rows = await q(
      `INSERT INTO daily_revenue_dept (department_id, revenue_date, amount, note, updated_at)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (department_id, revenue_date)
       DO UPDATE SET amount=$3, note=$4, updated_at=NOW() RETURNING *`,
      [department_id, revenue_date, amount, note||null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── LEVEL PLANS ──────────────────────────────────────────────
app.get('/api/plans', async (req, res) => {
  try {
    const { year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    res.json(await q(
      `SELECT lp.*, d.code AS dept_code, d.name AS dept_name
       FROM level_plans lp JOIN departments d ON d.id = lp.department_id
       WHERE lp.plan_year=$1 AND lp.plan_month=$2 ORDER BY d.id, lp.level`,
      [y, m]
    ));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/plans', async (req, res) => {
  try {
    const { department_id, plan_year, plan_month, level, plan_amount, team } = req.body;
    const teamVal = team || null;
    const rows = await q(
      `INSERT INTO level_plans (department_id, plan_year, plan_month, level, plan_amount, team, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (department_id, plan_year, plan_month, level, COALESCE(team, ''))
       DO UPDATE SET plan_amount=$5, updated_at=NOW() RETURNING *`,
      [department_id, plan_year, plan_month, level, plan_amount, teamVal]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ІСТОРІЯ ГРЕЙДІВ (закриті місяці) ─────────────────────────
// Грейд діє З місяця effective_ym і далі, до наступного запису. Минулі місяці
// не змінюються: зміна грейду пише запис лише з поточного місяця. Базовий
// запис '0000-00' = грейд до першої зміни (щоб історія не «попливла»).
pool.query(`CREATE TABLE IF NOT EXISTS grade_history (
  employee_id INT NOT NULL,
  effective_ym TEXT NOT NULL,
  level TEXT NOT NULL,
  set_by TEXT,
  set_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (employee_id, effective_ym)
)`).catch(e => console.error('grade_history:', e.message));
// Місяці, за які тимчасово дозволено змінювати грейд (за замовчуванням минулі закриті)
pool.query(`CREATE TABLE IF NOT EXISTS grade_unlock (ym TEXT PRIMARY KEY, opened_at TIMESTAMPTZ DEFAULT NOW())`)
  .catch(e => console.error('grade_unlock:', e.message));
// Команда старшого менеджера в РЗПК: окреме поле (НЕ team — воно впливає на формули ЗП)
pool.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS squad_leader_id INT`)
  .catch(e => console.error('squad_leader_id:', e.message));
// Гарячі: суми по великих акціях (998 / 975 / 1149) — по 2%
pool.query(`ALTER TABLE salary_period
  ADD COLUMN IF NOT EXISTS sum_a998 NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sum_a975 NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sum_a1149 NUMERIC DEFAULT 0`)
  .catch(e => console.error('salary_period alter:', e.message));
pool.query(`CREATE TABLE IF NOT EXISTS ai_caller_orders (
  employee_id INT NOT NULL, calc_year INT NOT NULL, calc_month INT NOT NULL, period_no INT NOT NULL,
  orders NUMERIC DEFAULT 0, note TEXT, updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (employee_id, calc_year, calc_month, period_no))`)
  .catch(e => console.error('ai_caller_orders:', e.message));
pool.query(`ALTER TABLE ai_caller_orders ADD COLUMN IF NOT EXISTS team_bonus NUMERIC DEFAULT 0`)
  .catch(e => console.error('ai_caller_orders team_bonus:', e.message));
// Склад: НІЧНІ зміни (з 09.12.2026, 20:00-08:00) — окремі дані від денних
pool.query(`CREATE TABLE IF NOT EXISTS warehouse_night (
  employee_id INT NOT NULL, work_date DATE NOT NULL,
  pack6 INT DEFAULT 0, pack7 INT DEFAULT 0, pack8 INT DEFAULT 0, pack9 INT DEFAULT 0,
  glass INT DEFAULT 0, plastic INT DEFAULT 0, hours NUMERIC DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (employee_id, work_date))`)
  .catch(e => console.error('warehouse_night:', e.message));
// Гарячі: «ШІ виплата» — сума замовлень по ШІ (1,5%)
pool.query(`ALTER TABLE salary_period ADD COLUMN IF NOT EXISTS sum_ai NUMERIC DEFAULT 0`)
  .catch(e => console.error('salary_period sum_ai:', e.message));
function realYmKyiv() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kiev', year: 'numeric', month: '2-digit' }).format(new Date());
}
// SQL-вираз: грейд співробітника e на місяць ym ('YYYY-MM' — вираз/параметр)
function gradeAtSql(ymExpr) {
  return `COALESCE((SELECT gh.level FROM grade_history gh WHERE gh.employee_id = e.id AND gh.effective_ym <= ${ymExpr} ORDER BY gh.effective_ym DESC LIMIT 1), e.level)`;
}

// ── ЗАКРІПЛЕНИЙ ПЛАН ВІДДІЛУ НА МІСЯЦЬ ───────────────────────
// Одне фіксоване число на відділ/місяць. Якщо воно є — план відділу в /api/stats
// береться саме з нього і НЕ залежить від кількості людей/рівнів. Змінюється
// лише явно (у фронтенді — з підтвердженням).
pool.query(`CREATE TABLE IF NOT EXISTS plan_locks (
  department_id INT NOT NULL,
  plan_year INT NOT NULL,
  plan_month INT NOT NULL,
  total_amount NUMERIC NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  updated_by TEXT,
  PRIMARY KEY (department_id, plan_year, plan_month)
)`).catch(e => console.error('plan_locks migration:', e.message));

app.put('/api/plan-locks', async (req, res) => {
  try {
    const { department_id, plan_year, plan_month, total_amount, updated_by } = req.body;
    const amt = parseFloat(total_amount) || 0;
    if (amt <= 0) {
      await q(`DELETE FROM plan_locks WHERE department_id=$1 AND plan_year=$2 AND plan_month=$3`,
        [department_id, plan_year, plan_month]);
      return res.json({ ok: true, removed: true });
    }
    const rows = await q(
      `INSERT INTO plan_locks (department_id, plan_year, plan_month, total_amount, updated_at, updated_by)
       VALUES ($1,$2,$3,$4,NOW(),$5)
       ON CONFLICT (department_id, plan_year, plan_month)
       DO UPDATE SET total_amount=$4, updated_at=NOW(), updated_by=$5 RETURNING *`,
      [department_id, plan_year, plan_month, amt, updated_by || null]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Видалення конкретного плану (коли поле очистили в інтерфейсі — має справді
// прибрати рядок з БД, а не просто лишити старе значення).
app.delete('/api/plans', async (req, res) => {
  try {
    const { department_id, plan_year, plan_month, level, team } = req.body;
    const teamVal = team || null;
    await q(
      `DELETE FROM level_plans
       WHERE department_id=$1 AND plan_year=$2 AND plan_month=$3 AND level=$4 AND COALESCE(team,'')=COALESCE($5,'')`,
      [department_id, plan_year, plan_month, level, teamVal]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── STATS: план відділу = сума планів активних менеджерів ────
app.get('/api/stats', async (req, res) => {
  try {
    const { year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);

    // Кількість активних менеджерів по рівнях, ВІДДІЛАХ і КОМАНДАХ (team) —
    // потрібно для РЗПК, де з вересня в кожної команди (Роздріб/Малий опт/
    // Ресейл) може бути свій окремий план. Для решти відділів team просто
    // ігнорується (там team-специфічних планів нема — рахується як раніше).
    // РОП, тімлід і керівник не рахуються в план
    const empCounts = await q(`
      SELECT d.id AS dept_id, d.code AS dept_code, gl.lvl AS level, e.team, COUNT(*) AS cnt
      FROM employees e JOIN departments d ON d.id = e.department_id
      JOIN LATERAL (SELECT ${gradeAtSql(`to_char($1::date,'YYYY-MM')`)} AS lvl) gl ON true
      WHERE e.is_active = true
        AND e.role NOT IN ('rop','head','teamlead')
        AND gl.lvl != 'new'
        -- звільнені до початку місяця не входять в план (is_active могли не
        -- перемкнути) — та сама логіка, що в GET /api/employees і Фінансах
        AND NOT (COALESCE((SELECT MAX(se.entry_date) FROM schedule_entries se
                           WHERE se.employee_id = e.id AND se.status = '-'),
                          DATE '9999-12-31') < $1::date)
        -- ще не прийняті (start_date пізніше початку місяця) в план цього місяця не входять
        AND (e.start_date IS NULL OR e.start_date <= $1::date)
        -- ПЛАН НЕ МІНЯЄТЬСЯ від додавання нових людей протягом місяця: хто доданий
        -- в систему вже ПІСЛЯ 1-го числа цього місяця — у плані цього місяця не
        -- рахується (з наступного місяця — рахується)
        AND NOT (e.created_at >= ($1::date + 1) AND e.created_at < ($1::date + INTERVAL '1 month'))
      GROUP BY d.id, d.code, gl.lvl, e.team
    `, [start]);

    const plans = await q(`
      SELECT * FROM level_plans
      WHERE plan_year=$1 AND plan_month=$2`, [y, m]);

    let locks = [];
    try {
      locks = await q(`SELECT department_id, total_amount FROM plan_locks WHERE plan_year=$1 AND plan_month=$2`, [y, m]);
    } catch (_) { locks = []; }

    const revDetail = await q(`
      SELECT e.department_id, SUM(rd.amount) AS total
      FROM daily_revenue_detail rd JOIN employees e ON e.id = rd.employee_id
      WHERE rd.revenue_date BETWEEN $1 AND $2
      GROUP BY e.department_id`, [start, end]);

    const revDept = await q(`
      SELECT department_id, SUM(amount) AS total
      FROM daily_revenue_dept
      WHERE revenue_date BETWEEN $1 AND $2
      GROUP BY department_id`, [start, end]);

    const statusStats = await q(`
      SELECT d.code AS dept_code, se.status, COUNT(*) AS cnt
      FROM schedule_entries se
      JOIN employees e ON e.id = se.employee_id
      JOIN departments d ON d.id = e.department_id
      WHERE se.entry_date BETWEEN $1 AND $2 AND e.is_active = true
      GROUP BY d.code, se.status`, [start, end]);

    const depts = await q('SELECT * FROM departments ORDER BY id');
    const result = depts.map(dept => {
      let planTotal = 0;
      const planBreakdown = {};
      ['top','mid','jun'].forEach(lvl => {
        // рядки цього рівня в цьому відділі, розбиті по team (для РЗПК — до 3 команд)
        const rowsForLevel = empCounts.filter(r => r.dept_id === dept.id && r.level === lvl);
        let cnt = 0, subtotal = 0;
        rowsForLevel.forEach(r => {
          const c = parseInt(r.cnt) || 0;
          // спершу шукаємо план саме для цієї команди (team), інакше — дефолтний (team IS NULL)
          const teamPlan = r.team ? plans.find(p => p.department_id === dept.id && p.level === lvl && p.team === r.team) : null;
          const planRow = teamPlan || plans.find(p => p.department_id === dept.id && p.level === lvl && !p.team);
          const pamt = parseFloat(planRow?.plan_amount || 0);
          cnt += c; subtotal += c * pamt;
        });
        // Якщо в цьому відділі нікого цього рівня в плані нема (напр. усі — новачки цього
        // місяця, їх у план відділу не рахують) — для підказки плану в картці беремо
        // ставку плану рівня напряму (default без team, або будь-яку команди)
        let ppp = cnt ? subtotal / cnt : 0;
        if (!cnt) {
          const fb = plans.find(p => p.department_id === dept.id && p.level === lvl && !p.team && parseFloat(p.plan_amount) > 0)
                  || plans.find(p => p.department_id === dept.id && p.level === lvl && parseFloat(p.plan_amount) > 0);
          ppp = fb ? parseFloat(fb.plan_amount) : 0;
        }
        planBreakdown[lvl] = { cnt, plan_per_person: ppp, subtotal };
        planTotal += subtotal;
      });

      // закріплений план перекриває розрахунковий (від кількості людей)
      const lockRow = locks.find(l => l.department_id === dept.id);
      const planLocked = !!lockRow;
      if (lockRow) planTotal = parseFloat(lockRow.total_amount) || planTotal;

      const detailRow = revDetail.find(r => r.department_id === dept.id);
      const deptRow   = revDept.find(r => r.department_id === dept.id);
      const factTotal = Math.max(
        parseFloat(detailRow?.total || 0),
        parseFloat(deptRow?.total   || 0)
      );

      const pct = planTotal > 0 ? Math.round(factTotal / planTotal * 100) : 0;

      const statuses = {};
      statusStats.filter(s => s.dept_code === dept.code)
        .forEach(s => { statuses[s.status] = parseInt(s.cnt); });

      return {
        dept_id:   dept.id,
        dept_code: dept.code,
        dept_name: dept.name,
        plan_total: planTotal,
        plan_locked: planLocked,
        plan_breakdown: planBreakdown,
        fact_total: factTotal,
        pct,
        statuses,
      };
    });

    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Підказка грейду РЗПК за 2 попередні місяці (док. розд. 2) ──
app.get('/api/employees/:id/grade-suggest', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const ym = String(req.query.ym || '');
    const mm = ym.match(/^(\d{4})-(\d{2})$/);
    if (!mm) return res.status(400).json({ error: 'ym=YYYY-MM' });
    let y = parseInt(mm[1]), m = parseInt(mm[2]);
    const months = [];
    for (let i = 0; i < 2; i++) { m--; if (m < 1) { m = 12; y--; } months.push([y, m]); }
    const emp = (await q('SELECT level, start_date FROM employees WHERE id=$1', [id]))[0];
    if (!emp) return res.status(404).json({ error: 'not found' });
    const out = [];
    for (const [yy, mo] of months) {
      const r = (await q('SELECT plan_amount, fact_amount FROM salary_calc WHERE employee_id=$1 AND calc_year=$2 AND calc_month=$3', [id, yy, mo]))[0];
      const plan = r ? parseFloat(r.plan_amount) || 0 : 0;
      const fact = r ? parseFloat(r.fact_amount) || 0 : 0;
      out.push({ ym: `${yy}-${String(mo).padStart(2, '0')}`, plan, fact, pct: plan > 0 ? Math.round(fact / plan * 1000) / 10 : null });
    }
    const have = out.filter(o => o.pct != null);
    // Новачок: з 2-го місяця грейд — за результатом 1-го місяця (док. розд. 8)
    const sd = emp.start_date ? String(emp.start_date instanceof Date ? emp.start_date.toISOString() : emp.start_date).slice(0, 7) : '';
    if (sd && sd === out[0].ym && have.length >= 1 && have[0].ym === out[0].ym) {
      const p1 = have[0].pct;
      return res.json({ months: out, avg: p1, current: emp.level, suggested: p1 >= 110 ? 'top' : p1 >= 80 ? 'mid' : 'jun', reason: `Перший місяць роботи: ${p1}% — грейд за результатом 1-го місяця` });
    }
    if (have.length < 2) return res.json({ months: out, current: emp.level, suggested: null, reason: 'Немає даних плану/факту за 2 попередні місяці' });
    const avg = Math.round((have[0].pct + have[1].pct) / 2 * 10) / 10;
    const byAvg = avg >= 110 ? 'top' : avg >= 80 ? 'mid' : 'jun';
    const rank = { jun: 0, mid: 1, top: 2 };
    const cur = rank[emp.level] != null ? emp.level : null;
    let suggested = byAvg, reason = `Середнє за 2 міс.: ${avg}%`;
    if (cur && rank[byAvg] < rank[cur]) {
      const floor = cur === 'top' ? 110 : 80;
      if (!have.every(o => o.pct < floor)) {
        suggested = cur;
        reason += `. Пониження — лише якщо обидва місяці нижче ${floor}%, тут ні — грейд лишається`;
      }
    }
    res.json({ months: out, avg, current: emp.level, suggested, reason });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SALARY ───────────────────────────────────────────
app.get('/api/salary', async (req, res) => {
  try {
    const { year, month, dept } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    let sql = `SELECT s.*, e.name AS emp_name, d.code AS dept_code
               FROM salary_calc s
               JOIN employees e ON e.id = s.employee_id
               JOIN departments d ON d.id = e.department_id
               WHERE s.calc_year=$1 AND s.calc_month=$2`;
    const params = [y, m];
    if (dept) { sql += ' AND d.code=$3'; params.push(dept); }
    res.json(await hideRestrictedRows(req, await q(sql, params)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/salary', requireAuth, async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, plan_amount, fact_amount, returns_pct, worked_days, senior_bonus, penalty, note, bonus_manual, avg_check_ok, calls_ok, approval_ok } = req.body;
    // перевірка прав: ЗП можна вводити лише своїм відділам
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    // права — по ефективному відділу НА ЦЕЙ МІСЯЦЬ (а не поточному): людину могли
    // перевести в інший відділ уже після того, як за неї вводять минулий місяць
    const effCode = await effectiveDeptCode(employee_id, calc_year, calc_month);
    if (effCode && !canDept(req.user, effCode))
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    if (req.user.only_employee_id && req.user.only_employee_id !== parseInt(employee_id))
      return res.status(403).json({ error: 'Немає доступу до цього співробітника' });
    // ЧАСТКОВЕ ОНОВЛЕННЯ: якщо поле не передано (undefined) — лишаємо те, що вже
    // збережено, а не скидаємо. Раніше збереження лише плану/обороту (поле в
    // «Планах») стирало галочки Середній чек/Дзвінки/Аппрув і ручну доплату.
    const prev = (await q(
      `SELECT * FROM salary_calc WHERE employee_id=$1 AND calc_year=$2 AND calc_month=$3`,
      [employee_id, calc_year, calc_month]))[0] || {};
    const keep = (v, old, dflt) => (v === undefined ? (old !== undefined && old !== null ? old : dflt) : v);
    const boolKeep = (v, old) => (v === undefined ? old === true : v === true);
    const rows = await q(
      `INSERT INTO salary_calc (employee_id, calc_year, calc_month, plan_amount, fact_amount, returns_pct, worked_days, senior_bonus, penalty, note, bonus_manual, avg_check_ok, calls_ok, approval_ok, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET plan_amount=$4, fact_amount=$5, returns_pct=$6, worked_days=$7, senior_bonus=$8, penalty=$9, note=$10, bonus_manual=$11, avg_check_ok=$12, calls_ok=$13, approval_ok=$14, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month,
       keep(plan_amount, prev.plan_amount, 0), keep(fact_amount, prev.fact_amount, 0),
       keep(returns_pct, prev.returns_pct, 0) || 0, keep(worked_days, prev.worked_days, 0) || 0,
       keep(senior_bonus, prev.senior_bonus, 0) || 0, keep(penalty, prev.penalty, 0) || 0,
       keep(note, prev.note, null) || null, keep(bonus_manual, prev.bonus_manual, 0) || 0,
       boolKeep(avg_check_ok, prev.avg_check_ok), boolKeep(calls_ok, prev.calls_ok), boolKeep(approval_ok, prev.approval_ok)]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// НОВІ ФОРМУЛИ РЗПК (з вересня 2026): тімлід роздрібу, тімлід МО/ресейл,
// менеджер МО, менеджер B2B/реселери — ручне введення показників
// ═══════════════════════════════════════════════════════════
app.get('/api/teamlead-retail-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM teamlead_retail_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/teamlead-retail-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, plan_target, plan_fact, bonus_manual, penalty, note } = req.body;
    const rows = await q(
      `INSERT INTO teamlead_retail_salary (employee_id, calc_year, calc_month, plan_target, plan_fact, bonus_manual, penalty, note, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET plan_target=$4, plan_fact=$5, bonus_manual=$6, penalty=$7, note=$8, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, plan_target||0, plan_fact||0, bonus_manual||0, penalty||0, note||null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/teamlead-mo-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM teamlead_mo_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/teamlead-mo-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, returned_clients, bonus_manual, penalty, note, own_turnover } = req.body;
    const rows = await q(
      `INSERT INTO teamlead_mo_salary (employee_id, calc_year, calc_month, returned_clients, bonus_manual, penalty, note, own_turnover, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET returned_clients=$4, bonus_manual=$5, penalty=$6, note=$7, own_turnover=$8, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, returned_clients||0, bonus_manual||0, penalty||0, note||null, own_turnover||0]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/mo-manager-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM mo_manager_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/mo-manager-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, margin_amount, margin_pct, new_clients_count, discipline_ok, bonus_manual, penalty, note } = req.body;
    const rows = await q(
      `INSERT INTO mo_manager_salary (employee_id, calc_year, calc_month, margin_amount, margin_pct, new_clients_count, discipline_ok, bonus_manual, penalty, note, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET margin_amount=$4, margin_pct=$5, new_clients_count=$6, discipline_ok=$7, bonus_manual=$8, penalty=$9, note=$10, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, margin_amount||0, margin_pct||0, new_clients_count||0, discipline_ok!==false, bonus_manual||0, penalty||0, note||null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/b2b-manager-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM b2b_manager_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/b2b-manager-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, margin_amount, margin_pct, reseller_turnover, new_resellers_count, discipline_ok, bonus_manual, penalty, note } = req.body;
    const rows = await q(
      `INSERT INTO b2b_manager_salary (employee_id, calc_year, calc_month, margin_amount, margin_pct, reseller_turnover, new_resellers_count, discipline_ok, bonus_manual, penalty, note, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET margin_amount=$4, margin_pct=$5, reseller_turnover=$6, new_resellers_count=$7, discipline_ok=$8, bonus_manual=$9, penalty=$10, note=$11, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, margin_amount||0, margin_pct||0, reseller_turnover||0, new_resellers_count||0, discipline_ok!==false, bonus_manual||0, penalty||0, note||null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GOOGLE SHEETS EXPORT ─────────────────────────────
// Категоризація рядка деталізації ЗП (дзеркало клієнтської fundBreakdown/categorizeSalaryLabel
// з index.html) — для рядка "Ставка / % / Доплати / Штрафи" у шапці кожної вкладки експорту.
function categorizeSalaryLabel(label, amount) {
  if (/%/.test(label)) return 'pct';
  if (/Оклад|Ставка|Фікс|Переробка|Недопрацьовано|Упаковка|Фасовка|Вихід|Години × ставка|Аванс/.test(label)) return 'rate';
  return amount < 0 ? 'penalty' : 'bonus';
}
function fundBreakdown(rows) {
  let rate = 0, pct = 0, bonus = 0, penalty = 0;
  (rows || []).forEach(r => {
    (r.breakdown || []).forEach(item => {
      const cat = categorizeSalaryLabel(item.label, item.amount);
      if (cat === 'rate') rate += item.amount;
      else if (cat === 'pct') pct += item.amount;
      else if (cat === 'penalty') penalty += item.amount;
      else bonus += item.amount;
    });
  });
  return { rate, pct, bonus, penalty };
}

app.post('/api/export/salary', async (req, res) => {
  try {
    const { year, month, dept, sheet_name } = req.body;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const MONTHS = ['','Січень','Лютий','Березень','Квітень','Травень','Червень','Липень','Серпень','Вересень','Жовтень','Листопад','Грудень'];
    const LEVEL = {top:'ТОП',mid:'Мідл',jun:'Джун',new:'Новий'};
    const SCHEME_LABEL = {
      fixed_rate: 'Ставочник', mentor: 'Наставник', recruiter: 'Рекрутер',
      hourly: 'Вантажник (год.)', hourly_fixed: 'Вантажник (фікс+год.)',
      piece_warehouse: 'Склад-відрядник', warehouse_hybrid: 'Начальник складу',
      shift_rate: 'Позмінна оплата (2/2)', ops_manager: 'Операційний менеджер',
      hot: 'Гарячі продажі', rop: 'РОП', percent_plan: 'Продажі (% плану)',
      orders_count: 'Відмови (к-сть замовлень)', hot_cold: 'Холодка (гарячі)',
    };

    // всі рядки одним викликом — та сама логіка, що й на сторінці «Фінанси»,
    // тож суми завжди збігаються з дашбордом
    let financeRows = await computeFinanceRows(y, m, dept);
    if (!dept || dept === 'rzpk') {
      const coldRows = await computeHotColdRows(y, m);
      coldRows.forEach(r => { const b = buildBreakdown(r); r.breakdown = b.all; r.breakdown_components = b.components; });
      financeRows = financeRows.concat(coldRows);
      const allocRowsExport = await computeAllocatedAdjRows(y, m, 'rzpk');
      financeRows = financeRows.concat(allocRowsExport);
    }
    const rows = financeRows.filter(r => r.total != null);

    if (!rows.length) {
      return res.json({ ok:false, message:'Немає даних ЗП за цей місяць' });
    }

    // групуємо по відділу — кожен відділ отримає власну вкладку
    const byDept = {};
    rows.forEach(r => { (byDept[r.dept_code] = byDept[r.dept_code] || { name: r.dept_name, rows: [] }).rows.push(r); });

    const sheets = await getSheetsClient();
    const prefix = sheet_name || `ЗП ${m}.${y}`;
    const tabsWritten = [];

    for (const deptCode of Object.keys(byDept)) {
      const { name: deptName, rows: deptRows } = byDept[deptCode];
      const tabName = `${prefix} — ${deptName}`.slice(0, 99); // ліміт Google Sheets на назву вкладки

      let sheetId = null;
      try {
        const addResp = await sheets.spreadsheets.batchUpdate({
          spreadsheetId: SHEET_ID,
          resource: { requests: [{ addSheet: { properties: { title: tabName } } }] }
        });
        sheetId = addResp.data.replies[0].addSheet.properties.sheetId;
      } catch (e) {
        // вкладка вже є — знайти її sheetId для форматування
        try {
          const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
          const found = (meta.data.sheets || []).find(s => s.properties.title === tabName);
          sheetId = found ? found.properties.sheetId : null;
        } catch (e2) { sheetId = null; }
      }

      const fb = fundBreakdown(deptRows);
      const fundLine = [`Ставка: ${Math.round(fb.rate)}`, `%: ${Math.round(fb.pct)}`,
        `Доплати: ${Math.round(fb.bonus)}`, `Штрафи: ${fb.penalty ? '-' + Math.round(Math.abs(fb.penalty)) : 0}`,
        `Фонд відділу: ${Math.round(deptRows.reduce((s,r)=>s+(r.total||0),0))}`];

      let values;
      const headerRowIndices = []; // рядки-заголовки колонок (0-індекс) — для жирного+заливки+заморозки

      if (deptCode === 'hot') {
        // гарячі — фіксовані 14 колонок компонентів (7 на період × 2 періоди)
        values = [
          [`ЗП ${MONTHS[m]} ${y} — ${deptName}`],
          fundLine,
        ];
        headerRowIndices.push(values.length);
        values.push(['ІМЯ','Рівень',
           'П1: Ставка','П1: ОФІС1345 %','П1: Паста %','П1: ОФІС2 %','П1: Акція230 %','П1: Доплата','П1: Штраф',
           'П2: Ставка','П2: ОФІС1345 %','П2: Паста %','П2: ОФІС2 %','П2: Акція230 %','П2: Доплата','П2: Штраф',
           'Корегування','Виплата1','Виплата2','РАЗОМ']);
        deptRows.forEach(r => {
          const p1 = r.period1 || {}, p2 = r.period2 || {};
          values.push([
            r.name, LEVEL[r.level] || r.level,
            p1.rate||0, p1.pay_office||0, p1.pay_pasta||0, p1.pay_office2||0, p1.pay_action||0, p1.bonus||0, p1.penalty||0,
            p2.rate||0, p2.pay_office||0, p2.pay_pasta||0, p2.pay_office2||0, p2.pay_action||0, p2.bonus||0, p2.penalty||0,
            r.adj_total || '', r.payout1 ?? '', r.payout2 ?? '', r.total,
          ]);
        });
      } else {
        // Продажі/відмови (percent_plan/orders_count) — окремий блок з "рідними"
        // бізнес-колонками (План/Оборот/% повернень/Ставка/Бонус%…), як і раніше.
        // Все, що НЕ percent_plan/orders_count (РОП, холодка, ставочники, склад,
        // наставник, рекрутер) — другий блок нижче, універсальним форматом
        // (компонент/сума з деталізації), бо там немає єдиної спільної формули.
        const salesRows = deptRows.filter(r => r.scheme_type === 'percent_plan' || r.scheme_type === 'orders_count');
        const otherSchemeRows = deptRows.filter(r => r.scheme_type !== 'percent_plan' && r.scheme_type !== 'orders_count');

        values = [[`ЗП ${MONTHS[m]} ${y} — ${deptName}`], fundLine];

        if (salesRows.length) {
          headerRowIndices.push(values.length);
          values.push(['ІМЯ','Рівень','Кол роб.днів','План','Оборот','% повернень','Ставка','Бонус %','% бонус грн','Переробка','Навчання','Доплата','Штраф','Корегування','Виплата1','Виплата2','РАЗОМ']);
          salesRows.forEach(r => {
            values.push([
              r.name, LEVEL[r.level] || r.level, r.worked_days ?? '',
              r.plan ?? '', r.fact ?? '', (r.returns_pct ?? 0) + '%',
              r.rate ?? 0, (r.bonus_pct ?? 0) + '%', r.bonus ?? 0,
              r.overtime || '', r.train_pay || '', r.senior_bonus || '', r.penalty || '',
              r.adj_total || '',
              r.payout1 != null ? r.payout1 : (r.advance != null ? r.advance : ''),
              r.payout2 != null ? r.payout2 : (r.remainder != null ? r.remainder : ''),
              r.total,
            ]);
          });
        }

        if (otherSchemeRows.length) {
          if (salesRows.length) values.push([]); // порожній рядок-розділювач між блоками
          headerRowIndices.push(values.length);
          values.push(['ІМЯ','Рівень','Схема',
            'Компонент 1','Сума 1','Компонент 2','Сума 2','Компонент 3','Сума 3','Компонент 4','Сума 4',
            'Корегування','Виплата1','Виплата2','РАЗОМ']);
          otherSchemeRows.forEach(r => {
            const items = r.breakdown_components || [];
            const slots = [0,1,2,3].map(i => items[i] || null);
            values.push([
              r.name, LEVEL[r.level] || r.level, SCHEME_LABEL[r.scheme_type] || r.scheme_type || '',
              ...slots.flatMap(it => [it ? it.label : '', it ? it.amount : '']),
              r.adj_total || '',
              r.payout1 != null ? r.payout1 : (r.advance != null ? r.advance : ''),
              r.payout2 != null ? r.payout2 : (r.remainder != null ? r.remainder : ''),
              r.total,
            ]);
          });
        }
      }

      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `${tabName}!A1`,
        valueInputOption: 'USER_ENTERED',
        resource: { values },
      });

      // ── форматування: жирний заголовок, сірий фонд-рядок, жирні+залиті шапки
      //    колонок, заморожені верхні рядки + перша колонка, автоширина колонок ──
      let fmtError = null;
      if (sheetId != null) {
        try {
          const maxCols = Math.max(...values.map(v => v.length), 1);
          const requests = [
            // спершу розʼєднати title-рядок — інакше повторний merge при
            // переекспорті в ту саму вкладку падає з помилкою і ВЕСЬ
            // batchUpdate (усе форматування) мовчки скасовується
            { unmergeCells: {
                range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: maxCols },
            } },
            { repeatCell: {
                range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: maxCols },
                cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 12, foregroundColor: { red: 1, green: 1, blue: 1 } }, backgroundColor: { red: 0.16, green: 0.11, blue: 0.08 } } },
                fields: 'userEnteredFormat(textFormat,backgroundColor)',
            } },
            { mergeCells: {
                range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: maxCols },
                mergeType: 'MERGE_ALL',
            } },
            { repeatCell: {
                range: { sheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: maxCols },
                cell: { userEnteredFormat: { textFormat: { italic: true, fontSize: 9 }, backgroundColor: { red: 0.94, green: 0.92, blue: 0.87 } } },
                fields: 'userEnteredFormat(textFormat,backgroundColor)',
            } },
            { updateSheetProperties: {
                properties: { sheetId, gridProperties: { frozenRowCount: (headerRowIndices[0] ?? 1) + 1, frozenColumnCount: 1 } },
                fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount',
            } },
          ];
          headerRowIndices.forEach(idx => {
            requests.push({ repeatCell: {
              range: { sheetId, startRowIndex: idx, endRowIndex: idx + 1, startColumnIndex: 0, endColumnIndex: maxCols },
              cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.9, green: 0.86, blue: 0.78 } } },
              fields: 'userEnteredFormat(textFormat,backgroundColor)',
            } });
          });
          await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, resource: { requests } });
          // автоширина — окремим викликом, щоб помилка в ній (рідко) не скасовувала решту форматування
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: SHEET_ID,
            resource: { requests: [{ autoResizeDimensions: { dimensions: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: maxCols } } }] },
          });
        } catch (fmtErr) {
          fmtError = fmtErr.message;
          console.error('Sheets formatting error:', fmtErr.message);
        }
      }

      tabsWritten.push({ tab: tabName, count: deptRows.length, format_error: fmtError });
    }

    const fmtErrors = tabsWritten.filter(t => t.format_error);
    res.json({
      ok: true,
      message: `Експортовано ${rows.length} рядків у ${tabsWritten.length} вкладок: `
        + tabsWritten.map(t => `"${t.tab}" (${t.count})`).join(', ')
        + (fmtErrors.length ? ` ⚠️ Форматування не застосувалось: ${fmtErrors.map(t=>t.tab+' — '+t.format_error).join('; ')}` : ''),
      tabs: tabsWritten,
    });
  } catch(e) {
    console.error('Sheets export error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
// SALARY SCHEMES (оклади ставочників)
// ═══════════════════════════════════════════════════════════
app.get('/api/salary-schemes', async (req, res) => {
  try {
    res.json(await hideRestrictedRows(req, await q(`SELECT s.*, e.name AS emp_name, d.code AS dept_code
                      FROM salary_schemes s
                      JOIN employees e ON e.id = s.employee_id
                      JOIN departments d ON d.id = e.department_id`)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/salary-schemes', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, scheme_type, base_rate, norm_days, norm_type, fixed_amount,
            prev_base_rate, rate_change_date, prev_fixed_amount, fixed_amount_change_date,
            prev_scheme_type, scheme_type_change_date } = req.body;
    const empRow = await q(`SELECT d.code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.id=$1`, [employee_id]);
    if (empRow.length && !canDept(req.user, empRow[0].code))
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    if (req.user.only_employee_id && req.user.only_employee_id !== parseInt(employee_id))
      return res.status(403).json({ error: 'Немає доступу до цього співробітника' });
    const before = await q(`SELECT * FROM salary_schemes WHERE employee_id=$1`, [employee_id]);
    const rows = await q(
      `INSERT INTO salary_schemes (employee_id, scheme_type, base_rate, norm_days, norm_type, fixed_amount,
         prev_base_rate, rate_change_date, prev_fixed_amount, fixed_amount_change_date,
         prev_scheme_type, scheme_type_change_date, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
       ON CONFLICT (employee_id)
       DO UPDATE SET scheme_type=$2, base_rate=$3, norm_days=$4, norm_type=$5, fixed_amount=$6,
         prev_base_rate=$7, rate_change_date=$8, prev_fixed_amount=$9, fixed_amount_change_date=$10,
         prev_scheme_type=$11, scheme_type_change_date=$12, updated_at=NOW()
       RETURNING *`,
      [employee_id, scheme_type || 'fixed_rate', base_rate || 0, norm_days || 22, norm_type || 'fixed', fixed_amount || 0,
       (prev_base_rate === '' || prev_base_rate == null) ? null : prev_base_rate,
       rate_change_date || null,
       (prev_fixed_amount === '' || prev_fixed_amount == null) ? null : prev_fixed_amount,
       fixed_amount_change_date || null,
       prev_scheme_type || null, scheme_type_change_date || null]
    );
    try {
      await q(`INSERT INTO scheme_change_log (employee_id, changed_by, change_type, old_values, new_values)
                VALUES ($1,$2,'salary_scheme',$3,$4)`,
        [employee_id, req.user.full_name, JSON.stringify(before[0]||null), JSON.stringify(rows[0])]);
    } catch (logErr) { console.error('scheme_change_log insert failed:', logErr.message); }
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── МОТИВАЦІЯ ПРОДАЖНИКІВ: роль/команда/дата переходу на нову формулу ──
// Для відділів продажів (rzpk/refuse/reactivation/hot/...) саму формулу ЗП
// визначає НЕ salary_schemes, а поєднання employees.role + employees.team +
// employees.role_teamlead_since/prev_role. Цей ендпоінт дозволяє керівникам
// з доступом до ЗП міняти ці поля самостійно, без прямого доступу до БД.
app.put('/api/employee-motivation-role', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, role, team, role_teamlead_since, prev_role, custom_rop_rate } = req.body;
    const empRow = await q(`SELECT d.code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.id=$1`, [employee_id]);
    if (!empRow.length) return res.status(404).json({ error: 'Співробітник не знайдений' });
    if (!canDept(req.user, empRow[0].code)) return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    const before = await q(`SELECT role, team, role_teamlead_since, prev_role, custom_rop_rate FROM employees WHERE id=$1`, [employee_id]);
    const rows = await q(
      `UPDATE employees SET
         role = COALESCE($1, role),
         team = $2,
         role_teamlead_since = $3,
         prev_role = $4,
         custom_rop_rate = $5
       WHERE id=$6 RETURNING id, name, role, team, role_teamlead_since, prev_role, custom_rop_rate`,
      [role || null, team || null, role_teamlead_since || null, prev_role || null,
       (custom_rop_rate === '' || custom_rop_rate == null) ? null : custom_rop_rate, employee_id]
    );
    try {
      await q(`INSERT INTO scheme_change_log (employee_id, changed_by, change_type, old_values, new_values)
                VALUES ($1,$2,'role_motivation',$3,$4)`,
        [employee_id, req.user.full_name, JSON.stringify(before[0]||null), JSON.stringify(rows[0])]);
    } catch (logErr) { console.error('scheme_change_log insert failed:', logErr.message); }
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ЛОГ ЗМІН МОТИВАЦІЇ/СХЕМИ ЗП — хто/коли змінив (для прозорості) ──
// Також рахує людський опис зміни (було→стало, %), і обмежує видимість
// по dept_codes користувача — та сама логіка, що й доступ до Фінансів.
app.get('/api/scheme-change-log', requireFinance, async (req, res) => {
  try {
    const { employee_id, dept } = req.query;
    let sql = `SELECT l.*, e.name AS emp_name, d.code AS dept_code, d.name AS dept_name
               FROM scheme_change_log l
               JOIN employees e ON e.id = l.employee_id
               JOIN departments d ON d.id = e.department_id
               WHERE 1=1`;
    const params = [];
    if (employee_id) { sql += ` AND l.employee_id=$${params.length+1}`; params.push(parseInt(employee_id)); }
    if (dept) { sql += ` AND d.code=$${params.length+1}`; params.push(dept); }
    sql += ` ORDER BY l.changed_at DESC LIMIT 300`;
    let rows = await q(sql, params);
    if (req.user.depts) rows = rows.filter(r => req.user.depts.includes(r.dept_code));
    if (req.user.only_employee_id) rows = rows.filter(r => r.employee_id === req.user.only_employee_id);
    rows = rows.map(r => {
      const ov = r.old_values || {}, nv = r.new_values || {};
      const parts = [];
      if (r.change_type === 'salary_scheme') {
        const oldRate = parseFloat(ov.base_rate), newRate = parseFloat(nv.base_rate);
        if (!isNaN(oldRate) && !isNaN(newRate) && oldRate !== newRate) {
          const pct = oldRate ? Math.round((newRate - oldRate) / oldRate * 1000) / 10 : null;
          parts.push(`Ставка: ${oldRate}→${newRate} ₴${pct != null ? ` (${pct > 0 ? '+' : ''}${pct}%)` : ''}`);
        }
        const oldFixed = parseFloat(ov.fixed_amount), newFixed = parseFloat(nv.fixed_amount);
        if (!isNaN(oldFixed) && !isNaN(newFixed) && oldFixed !== newFixed) {
          const pct = oldFixed ? Math.round((newFixed - oldFixed) / oldFixed * 1000) / 10 : null;
          parts.push(`Фікс: ${oldFixed}→${newFixed} ₴${pct != null ? ` (${pct > 0 ? '+' : ''}${pct}%)` : ''}`);
        }
        if ((ov.scheme_type || null) !== (nv.scheme_type || null)) parts.push(`Схема: ${ov.scheme_type || '—'}→${nv.scheme_type || '—'}`);
      } else if (r.change_type === 'role_motivation') {
        if ((ov.role || null) !== (nv.role || null)) parts.push(`Роль: ${ov.role || '—'}→${nv.role || '—'}`);
        if ((ov.team || null) !== (nv.team || null)) parts.push(`Команда: ${ov.team || '—'}→${nv.team || '—'}`);
      }
      return { ...r, summary: parts.join('; ') || '(без видимих числових змін)' };
    });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// SALARY ADJUSTMENTS (корегування ЗП: премії, доплати, штрафи…)
// ═══════════════════════════════════════════════════════════
app.get('/api/salary-adjustments', async (req, res) => {
  try {
    const { employee_id, year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM salary_adjustments WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(employee_id)); }
    sql += ` ORDER BY created_at`;
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/salary-adjustments', async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, type, amount, comment, alloc_dept_code } = req.body;
    const rows = await q(
      `INSERT INTO salary_adjustments (employee_id, calc_year, calc_month, type, amount, comment, alloc_dept_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [employee_id, calc_year, calc_month, type || 'інше', amount || 0, comment || null, alloc_dept_code || null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/salary-adjustments/:id', async (req, res) => {
  try {
    await q(`DELETE FROM salary_adjustments WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ═══════════════════════════════════════════════════════════
// АВАНСИ, ВИДАНІ ЗАЗДАЛЕГІДЬ (наприклад готівкою серед місяця) —
// автоматично зменшують Виплату 1 (а якщо не вистачає — і Виплату 2),
// не змінюючи саму ставку/total.
// ═══════════════════════════════════════════════════════════
app.get('/api/advance-payments', async (req, res) => {
  try {
    const { employee_id, year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM advance_payments WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(employee_id)); }
    sql += ` ORDER BY created_at`;
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/advance-payments', requireFinance, async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, amount, payment_date, comment } = req.body;
    const rows = await q(
      `INSERT INTO advance_payments (employee_id, calc_year, calc_month, amount, payment_date, comment)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [employee_id, calc_year, calc_month, amount || 0, payment_date || null, comment || null]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/advance-payments/:id', requireFinance, async (req, res) => {
  try {
    await q(`DELETE FROM advance_payments WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ═══════════════════════════════════════════════════════════
// СКЛАД — відрядники (упаковка + фасовка + вихід)
// Тарифи упаковки: 6/7/8/9 грн; фасовка: скло 1 грн, пластик 1.5 грн
// День = pack6*6+pack7*7+pack8*8+pack9*9 + glass*1+plastic*1.5 + exit_rate
// ═══════════════════════════════════════════════════════════
function warehouseDayAmount(r) {
  const p = (r.pack6||0)*6 + (r.pack7||0)*7 + (r.pack8||0)*8 + (r.pack9||0)*9;
  const f = (r.glass||0)*1 + (r.plastic||0)*1.5;
  const exit = r.exit_rate == null ? 300 : (parseInt(r.exit_rate) || 0);
  return { pack: p, fasovka: f, exit, total: p + f + exit };
}

// Дата у форматі YYYY-MM-DD (Date -> ISO, рядок -> як є).
// ВАЖЛИВО: String(Date) дає "Tue Jul 14 2026..." — фронт такий формат не розуміє.
function ymd(v) {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v);
  return s.length >= 10 && s[4] === '-' ? s.slice(0, 10) : new Date(s).toISOString().slice(0, 10);
}

// Тільки фасовка (скло×1 + пластик×1.5), БЕЗ упаковки і виходу.
// Для гібридної схеми начальника складу (warehouse_hybrid).
function fasovkaDayAmount(r) {
  return (r.glass||0)*1 + (r.plastic||0)*1.5;
}

// Гібрид «оклад + упаковка» (замість фасовки): Усачов Сергій (Вінниця, id=234) —
// фіксований оклад (повний, незалежно від днів) + відрядна УПАКОВКА (6/7/8/9 грн).
const WAREHOUSE_PACK_HYBRID_IDS = [234];
function hybridVarAmount(empId, r) {
  return WAREHOUSE_PACK_HYBRID_IDS.includes(empId) ? warehouseDayAmount(r).pack : fasovkaDayAmount(r);
}

// ── Ставка погодинних схем (hourly / hourly_fixed) на КОНКРЕТНИЙ день ──
// ПОДЕННИЙ розподіл rate_change_date/prev_base_rate — на відміну від
// CASE у основному SELECT s.base_rate (used для fixed_rate), який перемикає
// ставку ЦІЛИМИ МІСЯЦЯМИ (порівнює лише кінець періоду). Для погодинників
// дата зміни ставки часто припадає на середину місяця (напр. 14.09), і
// частину годин того самого місяця треба порахувати по старій ставці,
// частину — по новій. Дні СТРОГО ДО rate_change_date — стара ставка
// (prevRate), дні З rate_change_date включно — нова (currentRate).
function hourlyRateForDay(currentRate, prevRate, changeDate, dateStr) {
  const rate = parseFloat(currentRate) || 150;
  if (changeDate) {
    const cd = ymd(changeDate);
    if (cd && dateStr < cd) {
      const pr = parseFloat(prevRate);
      if (!isNaN(pr)) return pr;
    }
  }
  return rate;
}

// ── Ефективна фіксована частина (fixed_amount, схема hourly_fixed) за місяць ──
// На відміну від погодинної ставки, fixed_amount — це фіксована місячна
// сума, не прив'язана до окремих відпрацьованих днів (типу "5000 незалежно
// від графіка"). Тому при зміні fixed_amount ВСЕРЕДИНІ місяця розподіляємо
// пропорційно КАЛЕНДАРНИМ дням до/після дати зміни (а не робочим змінам).
// Дні СТРОГО ДО fixedAmountChangeDate — стара сума (у своїй частці),
// дні З fixedAmountChangeDate включно — нова.
//   • дата зміни в минулому місяці або раніше (<= початок місяця) → весь
//     місяць по НОВІЙ сумі;
//   • дата зміни в майбутньому місяці (> кінець місяця) → весь місяць по
//     СТАРІЙ сумі (зміна ще не настала);
//   • дата зміни всередині місяця → пропорційний розподіл по днях.
function fixedAmountForMonth(y, m, currentAmount, prevAmount, changeDate) {
  const cur = parseFloat(currentAmount) || 0;
  if (!changeDate) return cur;
  const pr = parseFloat(prevAmount);
  if (isNaN(pr)) return cur;
  const cd = ymd(changeDate);
  if (!cd) return cur;
  const daysInMonth = new Date(y, m, 0).getDate();
  const monthStart = `${y}-${String(m).padStart(2,'0')}-01`;
  const monthEnd = `${y}-${String(m).padStart(2,'0')}-${String(daysInMonth).padStart(2,'0')}`;
  if (cd <= monthStart) return cur;            // зміна вже настала до/на початку місяця — вся сума нова
  if (cd > monthEnd) return pr;                // зміна ще попереду — вся сума стара
  const changeDay = parseInt(cd.slice(8, 10)); // перший день по НОВІЙ сумі
  const daysOld = changeDay - 1;
  const daysNew = daysInMonth - daysOld;
  return (pr * daysOld + cur * daysNew) / daysInMonth;
}

app.get('/api/warehouse/daily', async (req, res) => {
  try {
    const { year, month, employee_id } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);
    let sql = `SELECT * FROM warehouse_daily WHERE work_date BETWEEN $1 AND $2`;
    const params = [start, end];
    if (employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(employee_id)); }
    sql += ` ORDER BY work_date`;
    const rows = await q(sql, params);
    res.json(rows.map(r => ({ ...r, work_date: ymd(r.work_date), calc: warehouseDayAmount(r) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/warehouse/daily', async (req, res) => {
  try {
    const { employee_id, work_date, pack6, pack7, pack8, pack9, glass, plastic, exit_rate } = req.body;
    const rows = await q(
      `INSERT INTO warehouse_daily (employee_id, work_date, pack6, pack7, pack8, pack9, glass, plastic, exit_rate, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (employee_id, work_date)
       DO UPDATE SET pack6=$3, pack7=$4, pack8=$5, pack9=$6, glass=$7, plastic=$8, exit_rate=$9, updated_at=NOW()
       RETURNING *`,
      [employee_id, work_date, pack6||0, pack7||0, pack8||0, pack9||0, glass||0, plastic||0, exit_rate==null?300:exit_rate]
    );
    const r = rows[0];
    res.json({ ...r, work_date: ymd(r.work_date), calc: warehouseDayAmount(r) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// СКЛАД — НІЧНІ ЗМІНИ (20:00-08:00, з 09.12.2026)
// Вихід 600 (завжди, навіть якщо план не виконано), упаковка +20% (7,20/8,40/9,60/10,80),
// фасовка +20% (скло 1,20 / пластик 1,80), вантажник 200 грн/год (години × 200, без виходу).
// План на ніч: упаковка ≥ 250 посилок, фасовка ≥ 2000 од. — на оплату НЕ впливає.
// ═══════════════════════════════════════════════════════════
const NIGHT_EXIT = 600, NIGHT_HOUR_RATE = 200;
const NIGHT_PLAN_PACK = 250, NIGHT_PLAN_FAS = 2000;
const r2 = v => Math.round(v * 100) / 100;
function nightDayAmount(r) {
  const pack = r2((r.pack6||0)*7.2 + (r.pack7||0)*8.4 + (r.pack8||0)*9.6 + (r.pack9||0)*10.8);
  const fasovka = r2((r.glass||0)*1.2 + (r.plastic||0)*1.8);
  const hours = parseFloat(r.hours) || 0;
  const hourPay = r2(hours * NIGHT_HOUR_RATE);
  const exit = hours > 0 ? 0 : NIGHT_EXIT;
  const total = r2(pack + fasovka + hourPay + exit);
  // та сама робота за денними ставками (для «переплати за ніч»)
  const dayPack = (r.pack6||0)*6 + (r.pack7||0)*7 + (r.pack8||0)*8 + (r.pack9||0)*9;
  const dayFas = (r.glass||0)*1 + (r.plastic||0)*1.5;
  const dayEq = r2(hours > 0 ? hours * 150 : 300 + dayPack + dayFas);
  const packCnt = (r.pack6||0)+(r.pack7||0)+(r.pack8||0)+(r.pack9||0);
  const fasCnt = (r.glass||0)+(r.plastic||0);
  // план: перевіряємо ті напрямки, що вносились; вантажник (години) — без плану
  let planOk = null;
  if (hours <= 0 && (packCnt > 0 || fasCnt > 0)) {
    planOk = (packCnt === 0 || packCnt >= NIGHT_PLAN_PACK) && (fasCnt === 0 || fasCnt >= NIGHT_PLAN_FAS);
  } else if (hours <= 0) planOk = false;
  return { pack, fasovka, exit, hours, hourPay, total, day_equiv: dayEq, over: r2(total - dayEq),
           pack_cnt: packCnt, fas_cnt: fasCnt, plan_ok: planOk };
}

app.get('/api/warehouse/night', async (req, res) => {
  try {
    const { year, month, employee_id } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);
    let sql = `SELECT * FROM warehouse_night WHERE work_date BETWEEN $1 AND $2`;
    const params = [start, end];
    if (employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(employee_id)); }
    sql += ` ORDER BY work_date`;
    const rows = await q(sql, params);
    res.json(rows.map(r => ({ ...r, work_date: ymd(r.work_date), calc: nightDayAmount(r) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/warehouse/night', async (req, res) => {
  try {
    const { employee_id, work_date, pack6, pack7, pack8, pack9, glass, plastic, hours } = req.body;
    const rows = await q(
      `INSERT INTO warehouse_night (employee_id, work_date, pack6, pack7, pack8, pack9, glass, plastic, hours, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (employee_id, work_date)
       DO UPDATE SET pack6=$3, pack7=$4, pack8=$5, pack9=$6, glass=$7, plastic=$8, hours=$9, updated_at=NOW()
       RETURNING *`,
      [employee_id, work_date, parseInt(pack6)||0, parseInt(pack7)||0, parseInt(pack8)||0, parseInt(pack9)||0,
       parseInt(glass)||0, parseInt(plastic)||0, parseFloat(hours)||0]);
    const r = rows[0];
    res.json({ ...r, work_date: ymd(r.work_date), calc: nightDayAmount(r) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/warehouse/night', async (req, res) => {
  try {
    const { employee_id, work_date } = req.query;
    await q(`DELETE FROM warehouse_night WHERE employee_id=$1 AND work_date=$2`, [employee_id, work_date]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// сума за місяць по відряднику
async function warehouseMonthTotal(employeeId, y, m) {
  const start = `${y}-${String(m).padStart(2,'0')}-01`;
  const end   = new Date(y, m, 0).toISOString().slice(0,10);
  const rows = await q(
    `SELECT * FROM warehouse_daily WHERE employee_id=$1 AND work_date BETWEEN $2 AND $3`,
    [employeeId, start, end]);
  let total = 0, days = 0;
  rows.forEach(r => { total += warehouseDayAmount(r).total; days += 1; });
  return { total, days };
}

// ═══════════════════════════════════════════════════════════
// СКЛАД — вантажники (почасова, ставка у base_rate, за замовч. 150/год)
// ═══════════════════════════════════════════════════════════
app.get('/api/hourly/daily', async (req, res) => {
  try {
    const { year, month, employee_id } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);
    let sql = `SELECT * FROM hourly_daily WHERE work_date BETWEEN $1 AND $2`;
    const params = [start, end];
    if (employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(employee_id)); }
    sql += ` ORDER BY work_date`;
    const rows = await q(sql, params);
    res.json(rows.map(r => ({ ...r, work_date: ymd(r.work_date) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/hourly/daily', async (req, res) => {
  try {
    const { employee_id, work_date, hours } = req.body;
    const rows = await q(
      `INSERT INTO hourly_daily (employee_id, work_date, hours, updated_at)
       VALUES ($1,$2,$3,NOW())
       ON CONFLICT (employee_id, work_date)
       DO UPDATE SET hours=$3, updated_at=NOW() RETURNING *`,
      [employee_id, work_date, hours || 0]
    );
    const r = rows[0];
    res.json({ ...r, work_date: ymd(r.work_date) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// РУШІЙ РОЗРАХУНКУ ЗП (ставочник fixed_rate)
// Ціна дня ЗАВЖДИ = оклад / 22.
// Еталон ("скільки днів мало бути") залежить від norm_type:
//   'fixed'          → завжди 22 (логісти). >22 доплата, <22 вирахування.
//   'month_workdays' → будні цього місяця (адмінка, бухгалтерія).
//                      відпрацював усі будні місяця = повна ставка,
//                      навіть якщо їх 20 (лютий) чи 23.
// Відпрацьована зміна = робочий статус (10-18, 8:30-16:30, удаленка, запізн, відробіт…).
// вих / больн / відпуск / навч — НЕ зміни.
// ═══════════════════════════════════════════════════════════
const WORK_STATUSES = ['10-18','11-18','10-17','9:30-17:30','9-17','9-18','9-19','9-19:30','10-19','10-19 гаряча','8:30-16:30','9-21','удаленка','запізн','відробіт'];
function isWorkStatus(status) {
  if (WORK_STATUSES.includes(status)) return true;
  // довільний час "9-17", "10:15-18:30" тощо; допускається пояснення після часу ("10-18 без об")
  return /^\d{1,2}(:\d{2})?-\d{1,2}(:\d{2})?(\s.*)?$/.test(status || '');
}

// Автогенерація циклу 2/2 для логістів з 1 жовтня 2026: 2 дні "9-21",
// 2 дні "вих", по колу. PHASE — зсув конкретного співробітника у 4-денному
// циклі відносно ANCHOR (0 = працює з першого дня циклу, 2 = навпаки, щоб
// завжди хтось один був на зміні). Повертає null, якщо співробітник не на
// цій схемі (тоді діє звичайний дефолт "9-21" без авто-вих).
const SHIFT22_ANCHOR = '2026-10-01';
const SHIFT22_PHASE = { 'Зайченко Олена': 0, 'Ільєнкова Ольга': 2 };
function shift22Status(empName, dateStr) {
  const phase = SHIFT22_PHASE[empName];
  if (phase == null || !dateStr) return null;
  const anchor = new Date(SHIFT22_ANCHOR + 'T00:00:00Z');
  const d = new Date(dateStr + 'T00:00:00Z');
  const daysDiff = Math.round((d - anchor) / 86400000);
  const pos = ((daysDiff + phase) % 4 + 4) % 4;
  return pos < 2 ? '9-21' : 'вих';
}

// Дефолтний статус за кодом відділу і днем тижня (дзеркало фронтенду).
// dateStr — дата запису (YYYY-MM-DD), потрібна для дато-залежних дефолтів
// (напр. новий графік складу з 1 жовтня 2026).
// Директ-менеджери (гарячий відділ): окрема група, графік за замовчуванням 10-21 (з 01.12.2026)
function isDirectManagerName(name) { return name === 'Желюбовська Анастасія' || name === 'Галаєва Анна' || name === 'Сотніков Олександр'; }
function defaultStatusFor(deptCode, dow, empName, dateStr) {
  if (['refuse','reactivation'].includes(deptCode)) return '9:30-17:30';
  if (empName === 'Климюк Марія') {
    if (dow === 0 || dow === 6) return 'вих';        // нд, сб
    if (dow === 4 || dow === 5) return 'удаленка';   // чт, пт
    return '10-18';                                   // пн, вт, ср
  }
  if (empName === 'Люльченко Артем' && (dow === 0 || dow === 6)) return 'вих';
  if (deptCode === 'admin' && empName === 'Мединська Ірина')
    return (dow === 0 || dow === 6) ? 'вих' : '9:30-17:30';
  if (deptCode === 'accounting') return (dow === 0 || dow === 6) ? 'вих' : '9-17';
  if (deptCode === 'warehouse') return (dateStr && dateStr >= '2026-10-01' && dateStr < '2026-11-01') ? '9:00-18:30' : '9-19';
  if (deptCode === 'rzpk') return (dateStr && dateStr >= '2026-10-01') ? '10-19' : '10-18';
  // Гарячі продажі: директ-менеджери — 10-21 (з 1 грудня 2026)
  if (deptCode === 'hot' && isDirectManagerName(empName) && dateStr && dateStr >= '2026-12-01') return '10-21';
  // Гарячі продажі: з 26 листопада 2026 — зміна 10-19
  if (deptCode === 'hot') return (dateStr && dateStr >= '2026-11-26') ? '10-19' : '10-18';
  // Вінниця, відділ продажу: з 1 листопада 2026 — зміна 10-19 (як у РЗПК)
  if (deptCode === 'vin_op') return (dateStr && dateStr >= '2026-11-01') ? '10-19' : '10-18';
  // логісти: з 1 жовтня 2026 — графік 2/2, зміна 9:00-21:00. Для співробітників
  // з відомою фазою циклу (SHIFT22_PHASE) — цикл генерується автоматично;
  // для решти — просто "9-21" щодня, вихідні ставлять собі вручну.
  if (deptCode === 'logistics') {
    if (dateStr && dateStr >= SHIFT22_ANCHOR) {
      const auto = shift22Status(empName, dateStr);
      return auto || '9-21';
    }
    return dow === 0 ? 'вих' : '8:30-16:30';
  }
  if (['management','training','admin','marketing','it'].includes(deptCode) && (dow === 0 || dow === 6)) return 'вих';
  return '10-18';
}

// Побудувати повний місяць статусів: збережені + дефолти для порожніх
function buildMonthEntries(y, m, savedEntries, deptCode, empName, startDate) {
  const saved = {};
  (savedEntries || []).forEach(e => { saved[String(e.entry_date).slice(0,10)] = e.status; });
  const n = new Date(y, m, 0).getDate();
  const out = [];
  for (let d = 1; d <= n; d++) {
    const date = `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const dow = new Date(y, m - 1, d).getDay();
    let status;
   const startYmd = startDate ? (startDate.toISOString ? startDate.toISOString().slice(0,10) : String(startDate).slice(0,10)) : null;
    if (date in saved) status = saved[date];
    else if (startYmd && date < startYmd) status = '';       // до старту порожньо
    else status = defaultStatusFor(deptCode, dow, empName, date);
    out.push({ entry_date: date, status });
  }
  return out;
}

// Порахувати відпрацьовані робочі зміни + дні навчання з набору статусів
function countWorkAndTrain(entries) {
  let worked = 0, train = 0;
  (entries || []).forEach(e => {
    if (isWorkStatus(e.status)) worked += 1;
    else if (e.status === 'навч') train += 1;
  });
  return { worked, train };
}

// Чи це ПЕРШИЙ місяць співробітника (не було реальних робочих днів у попередніх місяцях).
// Реальний день = будь-який збережений статус, КРІМ '-' (звільнення) і порожнього.
// Використовується для авансу продажів/відмов: новачок → обучення×100 + дні×8000/22, старий → фікс аванс.
async function isFirstWorkingMonth(employeeId, y, m) {
  const firstOfMonth = `${y}-${String(m).padStart(2,'0')}-01`;
  const rows = await q(
    `SELECT 1 FROM schedule_entries
     WHERE employee_id=$1 AND entry_date < $2
       AND status IS NOT NULL AND status <> '' AND status <> '-'
     LIMIT 1`,
    [employeeId, firstOfMonth]
  );
  return rows.length === 0;
}

// Новачок за ДАТОЮ ПРИЙОМУ: start_date потрапляє в поточний місяць (y,m).
// Прийнятий у цьому місяці -> новачок (аванс по днях+навчання).
// Прийнятий раніше або дата не задана -> старий (фікс аванс 7000/5000).
function isFirstMonthByStartDate(startDate, y, m) {
  if (!startDate) return false;
  const s = startDate.toISOString ? startDate.toISOString().slice(0, 10) : String(startDate).slice(0, 10);
  const sy = parseInt(s.slice(0, 4));
  const sm = parseInt(s.slice(5, 7));
  return sy === y && sm === m;
}

// Другий місяць роботи (наступний календарний після місяця прийому):
// теж ставка 15000 (пропорційно дням), але бонус 4% замість 5%.
function isSecondMonthByStartDate(startDate, y, m) {
  if (!startDate) return false;
  const s = startDate.toISOString ? startDate.toISOString().slice(0, 10) : String(startDate).slice(0, 10);
  const sy = parseInt(s.slice(0, 4));
  const sm = parseInt(s.slice(5, 7));
  let ny = sy, nm = sm + 1;
  if (nm > 12) { nm = 1; ny++; }
  return ny === y && nm === m;
}

// Ставка новачка 20 000 (Топ — 25 000) діє 2 місяці — для всіх відділів продажів.
//   місяць прийому + наступний (прийшов у жовтні → у грудні вже за грейдом).
// Далі — за грейдом. Для інших відділів — лише місяць прийому (як раніше).
function isNewcomerWindow(startDate, y, m, deptCode) {
  if (!startDate) return false;
  const s = startDate.toISOString ? startDate.toISOString().slice(0, 10) : String(startDate).slice(0, 10);
  const sy = parseInt(s.slice(0, 4)), sm = parseInt(s.slice(5, 7)), sd = parseInt(s.slice(8, 10));
  const diff = (y * 12 + m) - (sy * 12 + sm);
  return diff >= 0 && diff <= 1;
}

// кількість будніх днів (пн-пт) у місяці
function monthWeekdays(year, month) {
  const n = new Date(year, month, 0).getDate();
  let c = 0;
  for (let d = 1; d <= n; d++) {
    const dow = new Date(year, month - 1, d).getDay();
    if (dow !== 0 && dow !== 6) c++;
  }
  return c;
}

// ═══════════════════════════════════════════════════════════
// РОЗРАХУНОК ЗП: продажі (percent_plan) та відмови (orders_count)
// Дзеркало фронтового calcSalary. salRow — рядок salary_calc.
//
// Розбивка на 2 виплати:
//  Виплата 1 (аванс, 1-5 числа):
//    • НОВАЧОК (перший місяць, продажі І відмови однаково):
//         аванс = дні_навчання×100 + відпрацьовані_дні × (8000/22)
//    • СТАРИЙ:
//         продажі → 7000 фікс
//         відмови → 5000 фікс
//  Виплата 2 (15-20 числа) = max(0, total − аванс)
//    total = ставка + бонус% + переробка + навчання×100 + доплата − штраф
//    (навчання×100 входить у total як і раніше — не чіпаємо)
//
// opts = { workedFromGraph, trainDays, isFirstMonth } — з графіка місяця.
// Якщо opts не передані (старий виклик) — аванс рахується без графіка:
//   продажі → 7000, відмови → 5000, навчання = 0, новачок = false.
// ═══════════════════════════════════════════════════════════
function computeSalesSalary(salRow, isOrder, opts) {
  const o = opts || {};
  const trainDays   = parseInt(o.trainDays) || 0;
  const trainPay    = trainDays * TRAIN_DAY_PAY;
  const workedGraph = o.workedFromGraph != null ? parseInt(o.workedFromGraph) : 0;
  const isFirst     = !!o.isFirstMonth;
  const isSecondMonth = !!o.isSecondMonth;
  const newBaseRate = o.level === 'top' ? 25000 : 20000;   // ставка новачка: 20к, Топ — 25к

  // Аванс новачка (однаковий для продажів і відмов):
  //   дні_навчання×100 + відпрацьовані_дні × (8000/22)
  const newAdvance = () => Math.round(trainDays * TRAIN_DAY_PAY + workedGraph * NEW_DAY_BASE / 22);

  const manualFact = salRow ? (parseFloat(salRow.fact_amount) || 0) : 0;
  // Для новачків (1-й і 2-й місяць): якщо РОП ще не вписав "Факт обороту"
  // вручну, беремо суму зі щоденно внесеної виручки. Для решти — без змін.
  const fact = manualFact > 0 ? manualFact : ((isFirst || isSecondMonth) ? (parseFloat(o.revenueFromDetail) || 0) : 0);
  const plan = salRow ? (parseFloat(salRow.plan_amount) || 0) : 0;
  const ret  = salRow ? (parseFloat(salRow.returns_pct) || 0) : 0;
  // "Кількість роб. днів" — вручну вводить РОП разом з оборотом. Якщо ще не
  // ввів (0/не задано) — беремо реальну кількість відпрацьованих змін з графіка,
  // щоб days не показувало 0 для щойно прийнятих (і не спотворювало шкалу ставки).
  const manualDays = salRow ? (parseInt(salRow.worked_days) || 0) : 0;
  const days = manualDays > 0 ? manualDays : workedGraph;
  const seniorBonus = salRow ? (parseFloat(salRow.senior_bonus) || 0) : 0;
  const penalty = salRow ? (parseFloat(salRow.penalty) || 0) : 0;

  // ── СТАДІЯ АВАНСУ (оборот ще не введено) ──
  // 31 числа факт/план невідомі (повернення докапують). Показуємо ЛИШЕ виплату 1 (аванс).
  // Виплата 2 і total поки невизначені (null) — з'являться коли введуть оборот.
  if (!fact) {
    // якщо реальних відпрацьованих днів немає (0 змін — напр. звільнений
    // весь місяць, або графік ще не заповнений) — авансу не належить,
    // фіксована сума 7000/5000 видається лише тим, хто справді працює
    const advance = workedGraph <= 0 ? 0 : (isFirst ? newAdvance() : (isOrder ? ORDER_ADVANCE : SALES_ADVANCE));
    return {
      scheme_type: isOrder ? 'orders_count' : 'percent_plan',
      advance_stage: true,
      rate: 0, bonus_pct: 0, bonus: 0, pct: 0, orders: plan,
      clean_base: 0, returns_pct: ret, worked_days: days, overtime: 0,
      train_days: trainDays, train_pay: trainPay,
      worked_graph: workedGraph, is_first_month: isFirst,
      senior_bonus: seniorBonus, penalty, fact: 0, plan,
      total: null,                 // повна ЗП ще невідома
      payout1: advance,            // виплата 1 = аванс (є вже 31 числа)
      payout2: null,               // виплата 2 з'явиться з оборотом
      pay_schedule: 'sales',       // 1-ше аванс / 15-те залишок
      advance, remainder: null,
    };
  }

  const retExcess = Math.max(0, ret - 6);
  const retCorrection = fact * retExcess / 100;
  const cleanBase = fact - retCorrection;

  let rate = 0, bonusPct = 0, total = 0, pct = 0, overtimePay = 0;

  if (isOrder) {
    const orders = plan;                 // для відмов plan = к-сть замовлень
    if (orders >= 150) { rate = 11000; bonusPct = 9; }
    else if (orders >= 115) { rate = 10000; bonusPct = 8; }
    else if (orders >= 90) { rate = 9000; bonusPct = 7; }
    else { rate = 0; bonusPct = 5; }
    const fullRate = days >= 22 && orders >= 90;
    rate = fullRate ? rate : Math.round(rate * days / 22);
    const bonus = cleanBase * bonusPct / 100;
    overtimePay = Math.max(0, days - 22) * 450;
    total = rate + bonus + overtimePay + trainPay + seniorBonus - penalty;

    // Виплата 1 (аванс):
    //   новачок → навчання×100 + дні×8000/22
    //   старий  → 5000 фікс
    let payout1 = isFirst ? newAdvance() : ORDER_ADVANCE;
    if (payout1 > total) payout1 = Math.max(0, total);   // аванс не більший за підсумок
    const payout2 = Math.max(0, total - payout1);        // виплата 2 не від'ємна

    return { scheme_type:'orders_count', rate, bonus_pct:bonusPct, bonus, orders, clean_base:cleanBase,
             returns_pct:ret, worked_days:days, overtime:overtimePay,
             train_days:trainDays, train_pay:trainPay,
             worked_graph:workedGraph, is_first_month:isFirst,
             senior_bonus:seniorBonus, penalty, fact, plan,
             total, payout1, payout2,
             pay_schedule:'sales',
             advance:payout1, remainder:payout2 };
  } else {
    pct = plan > 0 ? Math.round(cleanBase / plan * 100) : 0;
    if (isFirst) {
      // 1-й місяць (новачок): немає реального плану — 5% від особистого
      // обороту, ставка 15000 ділиться пропорційно відпрацьованим дням.
      rate = Math.round(newBaseRate * Math.min(days, 22) / 22); bonusPct = 5;
    } else if (isSecondMonth) {
      // 2-й місяць: та сама ставка (пропорційно дням), але вже 4% від обороту
      rate = Math.round(newBaseRate * Math.min(days, 22) / 22); bonusPct = 4;
    } else if (days < 15 && pct < 80) { rate = 8000; bonusPct = 4; }
    else if (pct < 70) { rate = 13000; bonusPct = 4; }
    else if (pct < 80) { rate = 13000; bonusPct = 4.5; }
    else if (pct < 100) { rate = 15000; bonusPct = 5; }
    else if (pct < 110) { rate = 15000; bonusPct = 6; }
    else { rate = 15000; bonusPct = 7; }
    const bonus = cleanBase * bonusPct / 100;
    overtimePay = Math.max(0, days - 22) * 400;
    total = rate + bonus + overtimePay + trainPay + seniorBonus - penalty;

    // Виплата 1 (аванс):
    //   новачок (перший місяць) → навчання×100 + дні×8000/22
    //   старий → 7000 фікс
    let payout1 = isFirst ? newAdvance() : SALES_ADVANCE;
    if (payout1 > total) payout1 = Math.max(0, total);   // аванс не більший за підсумок
    const payout2 = Math.max(0, total - payout1);        // виплата 2 не від'ємна

    return { scheme_type:'percent_plan', rate, bonus_pct:bonusPct, bonus, pct, clean_base:cleanBase,
             returns_pct:ret, worked_days:days, overtime:overtimePay,
             train_days:trainDays, train_pay:trainPay,
             worked_graph:workedGraph, is_first_month:isFirst,
             senior_bonus:seniorBonus, penalty, fact, plan,
             total, payout1, payout2,
             pay_schedule:'sales',
             advance:payout1, remainder:payout2 };
  }
}

// ═══════════════════════════════════════════════════════════
// РОП — мотивація керівників відділів
// Ставка + KPI (СРЧ, Апрув) + план + % з особистих замовлень
// ═══════════════════════════════════════════════════════════
const ROP_CFG = {
  rzpk:   { rate: 15000, kpi: 5000, plan_bonus: 10000, own_pct: 0.05, mode: 'prop'  },
  refuse: { rate: 15000, kpi: 5000, plan_bonus: 5000,  own_pct: 0.07, mode: 'prop'  },
  hot:    { rate: 15000, kpi: 7500, plan_bonus: 0,     own_pct: 0,    mode: 'scale' },
};
// Шкала перевиконання для РОПа гарячої бази (% від ставки)
const ROP_HOT_SCALE = { 3:10, 4:15, 5:20, 6:28, 7:35, 8:42, 9:46, 10:50 };
function ropHotOverPct(over) {
  const o = Math.floor(over);
  if (o < 3) return 0;
  if (o <= 10) return ROP_HOT_SCALE[o] || 0;
  return Math.min(50 + (o - 10) * 5, 80);   // +5% за кожен % понад 10, стеля 80%
}

// ═══════════════════════════════════════════════════════════
// НАСТАВНИК — бонус за якість (середній бал тесту) + бонус за ІЕ групи
// ═══════════════════════════════════════════════════════════
const MENTOR_V2_CUTOVER_YM = '2026-10';   // нова мотивація наставника (затверджена 25.09.2026)
function mentorQualityBonus(score, v2) {
  const s = parseFloat(score) || 0;
  if (v2) {
    if (s <= 60) return 0;
    if (s <= 70) return 6500;
    if (s <= 78) return 7500;
    return 8000;
  }
  if (s <= 60) return 0;
  if (s <= 70) return 10000;
  if (s <= 78) return 11000;
  return 12000;   // 79-87 і вище — стеля 12000
}
function mentorIeBonus(ie, v2) {
  const v = parseFloat(ie) || 0;
  if (v2) {
    if (v >= 1.07) return 4000;
    if (v >= 0.90) return 2500;
    return 0;
  }
  if (v >= 1.07) return 6000;
  if (v >= 0.90) return 4000;
  return 0;
}
// Бонус за кількість випущених (лише нова мотивація)
function mentorCountBonus(n) {
  const c = parseInt(n) || 0;
  if (c >= 10) return 6000;
  if (c >= 7) return 5000;
  if (c >= 4) return 4000;
  if (c >= 1) return 2000;
  return 0;
}
pool.query(`ALTER TABLE mentor_salary ADD COLUMN IF NOT EXISTS grads_count INTEGER DEFAULT 0`)
  .catch(e => console.error('grads_count migration:', e.message));

// ── РОП РЗПК: нова мотивація (з вересня 2026) ──
// ЗП = 35 000 + бонус за план (90%:5000 / 95%:7500 / 100%:10000)
//      + 3,5% від перевиконання (лише якщо маржинальність відділу ≥ 50%)
//      + 3 000 за СРЧ + 3 000 за апрув
const ROP_V2_CUTOVER_YM = '2026-09';
function computeRopRzpkV2(row) {
  const r = row || {};
  const rate = 35000;
  const planTarget = parseFloat(r.plan_target) || 0;
  const planFact   = parseFloat(r.plan_fact)   || 0;
  const pct = planTarget > 0 ? (planFact / planTarget * 100) : 0;
  let tier = 0;
  if (pct >= 100) tier = 10000;
  else if (pct >= 95) tier = 7500;
  else if (pct >= 90) tier = 5000;
  const marginOk = !!r.margin_ok;
  const overBonus = (pct > 100 && marginOk) ? Math.round((planFact - planTarget) * 0.035) : 0;
  const srchOk = !!r.srch_ok, aprOk = !!r.apr_ok;
  const payKpi = (srchOk ? 3000 : 0) + (aprOk ? 3000 : 0);
  const bonus = parseFloat(r.bonus) || 0;
  const penalty = parseFloat(r.penalty) || 0;
  const payPlan = tier + overBonus;
  const total = rate + payKpi + payPlan + bonus - penalty;
  return {
    scheme_type: 'rop', dept_code: 'rzpk', rop_v2: true,
    rate, plan_target: planTarget, plan_fact: planFact,
    plan_pct: Math.round(pct * 10) / 10,
    srch_ok: srchOk, apr_ok: aprOk, kpi_each: 3000, pay_kpi: payKpi,
    margin_ok: marginOk, over_bonus: overBonus,
    pay_plan: payPlan, plan_bonus_max: 10000,
    own_sum: 0, own_hot: 0, own_cold: 0, pay_own: 0,
    bonus, penalty, total,
  };
}
pool.query(`ALTER TABLE rop_salary ADD COLUMN IF NOT EXISTS margin_ok BOOLEAN DEFAULT false`)
  .catch(e => console.error('margin_ok migration:', e.message));

function computeRopSalary(deptCode, row, customRate, ym) {
  const C = ROP_CFG[deptCode];
  if (!C) return null;
  if (deptCode === 'rzpk' && ym && ym >= ROP_V2_CUTOVER_YM) return computeRopRzpkV2(row);
  const rate = (customRate != null && parseFloat(customRate) > 0) ? parseFloat(customRate) : C.rate;
  const r = row || {};
  const planTarget = parseFloat(r.plan_target) || 0;
  const planFact   = parseFloat(r.plan_fact)   || 0;
  const srchOk = !!r.srch_ok, aprOk = !!r.apr_ok;
  const pct = planTarget > 0 ? (planFact / planTarget * 100) : 0;

  // KPI виплачуються незалежно від плану
  let payKpi = 0;
  if (srchOk) payKpi += C.kpi;
  if (aprOk)  payKpi += C.kpi;

  // Доплата за план
  let payPlan = 0;
  if (C.mode === 'scale') {
    // гаряча: бонус лише якщо ОБИДВА KPI виконані і є перевиконання
    if (srchOk && aprOk && pct > 100) payPlan = rate * ropHotOverPct(pct - 100) / 100;
  } else {
    // РЗПК / відмови: пропорційно, від 80%
    if (pct >= 80) payPlan = C.plan_bonus * pct / 100;
  }

  // Відсоток з особистих замовлень
let payOwn = 0;
  if (deptCode === 'hot') {
    payOwn = (parseFloat(r.own_hot) || 0) * 0.02 + (parseFloat(r.own_cold) || 0) * 0.05;
  } else {
    payOwn = (parseFloat(r.own_sum) || 0) * C.own_pct;
  }

  const bonus = parseFloat(r.bonus) || 0;
  const penalty = parseFloat(r.penalty) || 0;
  // ШІ виплата (гаряча): 1,5% від замовлень ІІ
  const payAi = deptCode === 'hot' ? (parseFloat(r.own_ai) || 0) * 0.015 : 0;
  const total = rate + payKpi + payPlan + payOwn + payAi + bonus - penalty;

  return {
    scheme_type: 'rop', dept_code: deptCode,
    rate, plan_target: planTarget, plan_fact: planFact,
    plan_pct: Math.round(pct * 10) / 10,
    srch_ok: srchOk, apr_ok: aprOk, kpi_each: C.kpi, pay_kpi: payKpi,
    pay_plan: payPlan, plan_bonus_max: C.plan_bonus,
    own_sum: parseFloat(r.own_sum) || 0,
    own_hot: parseFloat(r.own_hot) || 0,
    own_cold: parseFloat(r.own_cold) || 0,
    pay_own: payOwn, own_ai: parseFloat(r.own_ai) || 0, pay_ai: payAi, bonus, penalty, total,
  };
}

// ═══════════════════════════════════════════════════════════
// ГАРЯЧІ ПРОДАЖІ — розрахунок за період (1-14 або 15-кінець)
// Ставка: Інста(директ) 450×зміни; Дзвінки 350×зміни + 50×(години понад 7)
// Відсотки: офіс 2%, паста 2%, офіс2 (відмови/недзвін) 5%,
//           акція 230 — 2.5% якщо СРЧ>=1000, інакше 2%
// ═══════════════════════════════════════════════════════════
// Години зміни: спершу відомий статус зі словника, інакше парсимо довільний час "HH-HH"/"HH:MM-HH:MM"
// (щоб зміни, введені РОПом вручну через кнопку "Свій", теж рахувались)
// статуси, які НЕ вважаються фактично відпрацьованим днем, навіть якщо введені
// довільним текстом через "Свій графік" (лікарняний, відпустка, вихідний, звільнення, навчання)
const HOT_EXCLUDE_RE = /вих|больн|хвор|заболел|лікарн|відпуст|відпуск|отпуск|звіл|навч/i;

function hotShiftHours(status) {
  if (STATUS_HOURS[status] != null) return STATUS_HOURS[status];
  const s = (status || '').trim();
  if (!s) return null;
  // явний час будь-де в рядку (щоб ловити "удаленка 8-17", "удаленка 9:00-18:00" тощо —
  // час, введений РОПом вручну через кнопку "Свій графік" разом із текстовою приміткою)
  const m = /(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?/.exec(s);
  if (m) {
    const sh = parseInt(m[1]), sm = m[2] ? parseInt(m[2]) : 0;
    const eh = parseInt(m[3]), em = m[4] ? parseInt(m[4]) : 0;
    let start = sh + sm / 60, end = eh + em / 60;
    if (end <= start) end += 24;
    return end - start;
  }
  // часу в тексті немає: якщо це лікарняний/відпустка/вихідний/звільнення/навчання — не робочий день
  if (HOT_EXCLUDE_RE.test(s)) return null;
  // будь-який інший довільний текст, поставлений через "Свій графік" — рахуємо як повний робочий день
  return 8;
}

function computeHotPeriod(entries, per, isInsta, ym) {
  // зміни і понаднормові години з графіка
  let shifts = 0, extraHours = 0;
  (entries || []).forEach(e => {
    const hrs = hotShiftHours(e.status);
    if (hrs != null && hrs > 0) {
      shifts += 1;
      if (!isInsta && hrs > HOT_BASE_HOURS) extraHours += (hrs - HOT_BASE_HOURS);
    }
  });
  const rate = isInsta
    ? HOT_RATE_INSTA * shifts
    : HOT_RATE_CALLS * shifts + HOT_HOUR_EXTRA * extraHours;

  const p = per || {};
  const sOffice  = parseFloat(p.sum_office)  || 0;
  const sPasta   = parseFloat(p.sum_pasta)   || 0;
  const sOffice2 = parseFloat(p.sum_office2) || 0;
  const sAction  = parseFloat(p.sum_action)  || 0;
  const srch     = parseFloat(p.srch_action) || 0;
  const bonus    = parseFloat(p.bonus)   || 0;
  const penalty  = parseFloat(p.penalty) || 0;
  const sAi      = parseFloat(p.sum_ai)  || 0;

  const sA998  = 0; // прибрано: акції 998/975/1149 — у загальній сумі
  const sA975  = 0;
  const sA1149 = 0; // прибрано: акції 998/975/1149 — у загальній сумі

  const actPct = srch >= HOT_SRCH_LIMIT ? HOT_PCT_ACTION_HI : HOT_PCT_ACTION_LO;
  const pastaOff = !!ym && ym >= HOT_PASTA_OFF_FROM_YM;
  const payOffice  = sOffice  * HOT_PCT_OFFICE;
  const payPasta   = pastaOff ? 0 : sPasta * HOT_PCT_PASTA;
  const payOffice2 = sOffice2 * HOT_PCT_OFFICE2;
  const payAction  = sAction  * actPct;
  const pay998  = sA998  * HOT_PCT_BIG;
  const pay975  = sA975  * HOT_PCT_BIG;
  const pay1149 = sA1149 * HOT_PCT_BIG;

  const payAi = sAi * HOT_PCT_AI;

  const total = rate + payOffice + payPasta + payOffice2 + payAction + pay998 + pay975 + pay1149 + payAi + bonus - penalty;

  return {
    shifts, extra_hours: extraHours, rate, is_insta: isInsta,
    sum_office: sOffice, pay_office: payOffice,
    sum_pasta: sPasta, pay_pasta: payPasta, pasta_off: pastaOff,
    sum_a998: sA998, pay_a998: pay998,
    sum_a975: sA975, pay_a975: pay975,
    sum_a1149: sA1149, pay_a1149: pay1149,
    sum_office2: sOffice2, pay_office2: payOffice2,
    sum_ai: sAi, pay_ai: payAi,
    sum_action: sAction, srch_action: srch,
    action_pct: actPct * 100, pay_action: payAction,
    bonus, penalty, total,
  };
}

// Дати періоду: 1 = 1-14, 2 = 15-кінець місяця
    function periodRange(y, m, no) {
      const last = new Date(y, m, 0).getDate();
      const mm = String(m).padStart(2, '0');
      return no === 1
        ? { from: `${y}-${mm}-01`, to: `${y}-${mm}-14` }
        : { from: `${y}-${mm}-15`, to: `${y}-${mm}-${String(last).padStart(2,'0')}` };
    }

// Лінійні керівники, у яких на 15-те лише півставки, а все решта — на 1-ше
const BONUS_ON_FIRST_IDS = [102, 108];   // Романенко Антон, Даніелла

// id співробітника -> норма годин на день (переробка по годинах, з жовтня 2026)
const OVERTIME_HOURS_NORM = { 160: 10, 162: 10 };
const OVERTIME_HOURS_FROM_YM = '2026-10';

function computeFixedRate(scheme, entries, salRow, y, m, adjustments, startDate, employeeId) {
  const base = parseFloat(scheme.base_rate) || 0;
  const normType = scheme.norm_type || 'fixed';
  // Ціна дня: 'month_workdays' → оклад / будні ЦЬОГО місяця (21 → /21, 22 → /22);
  // 'fixed' (логісти та ін. з нормою 22) → оклад / 22.
  const dayPrice = base / ((normType === 'month_workdays' && !(employeeId === 234)) ? (monthWeekdays(y, m) || 22) : 22);
  // Персональний виняток: СБ (id=206) отримує всю ЗП одним платежем 1-го числа,
  // без поділу на аванс 15-го і залишок 1-го наст.
  const SINGLE_PAYOUT_IDS = [206];                   // ціна дня завжди /22
  // Персональний виняток: філія Вінниця — Усачов Сергій (Склад, id=234) і
  // Усачов Артем (Керівник, id=236) отримують ПОВНИЙ оклад щомісяця незалежно
  // від кількості відпрацьованих днів (без утримань за пропуски, без різниці
  // між 31 і 25 робочими днями місяця), включно з першим (неповним) місяцем.
  const FLAT_OKLAD_NO_PRORATION_IDS = [236];   // 234 (Усачов Сергій) — з 14.12.2026 звичайна норма 22 дні (±дні × оклад/22)
  const isFlatOklad = !!(employeeId && FLAT_OKLAD_NO_PRORATION_IDS.includes(employeeId));
  // Усачов Сергій (234): норма 22 робочі дні (не за календарем місяця); повний оклад без
  // утримань за недобір, а кожен день СВЕРХ 22 оплачується за ціною дня (оклад / 22).
  const FLAT_OT22_IDS = [234];
  const isFlatOt22 = !!(employeeId && FLAT_OT22_IDS.includes(employeeId));
  // Новачок-ставочник: прийнятий у цьому місяці → платимо ЗА ВІДПРАЦЬОВАНІ ДНІ,
  // а не «оклад мінус пропуски» (інакше виходить занижена сума).
  const isNewStaff = !isFlatOklad && isFirstMonthByStartDate(startDate, y, m);

  // еталон днів
  const targetDays = isFlatOt22 ? 22 : (normType === 'month_workdays'
    ? monthWeekdays(y, m)
    : (parseInt(scheme.norm_days) || 22));

  // відпрацьовані зміни за графіком
  let worked = 0;
  entries.forEach(e => { if (isWorkStatus(e.status)) worked += 1; });

  // НІЧНІ зміни закривають денну норму (але без переробки понад норму: ніч і так
  // оплачується подвійною ціною дня окремо). Тобто 20 дн. + 7 ніч. при нормі 22 → 0, а не −2.
  const nightForNorm = entries.filter(e => e.status === 'ніч' || e.status === 'ніч-12').length;
  const diff = (worked >= targetDays)
    ? worked - targetDays                           // + переробка (лише за денні)
    : Math.min(0, worked + nightForNorm - targetDays);  // − недопрацював (ночі зараховуються у норму)
  const dayAdjust = diff * dayPrice;

  // ПЕРЕРОБКА ПО ГОДИНАХ (з жовтня 2026): для Довбня Наталья (160) і Шквира Марія (162)
  // норма дня — 10 год (9-19); кожна година СВЕРХ норми оплачується за ціною
  // дня / 10 (оклад / 22 / 10). Коротші дні ставку не зменшують.
  let otHours = 0;
  if (employeeId && OVERTIME_HOURS_NORM[employeeId] && `${y}-${String(m).padStart(2,'0')}` >= OVERTIME_HOURS_FROM_YM) {
    const normH = OVERTIME_HOURS_NORM[employeeId];
    entries.forEach(e => {
      if (!isWorkStatus(e.status)) return;
      const hrs = hotShiftHours(e.status);
      if (hrs != null && hrs > normH) otHours += (hrs - normH);
    });
    otHours = Math.round(otHours * 100) / 100;
  }
  const otPay = otHours > 0 ? Math.round(otHours * dayPrice / 10 * 100) / 100 : 0;

  // НІЧНІ зміни ставочника складу (статус 'ніч' 20:00-08:00): подвійна ціна дня за вихід
  // (РОП складу, 12.12.2026). Нічна зміна не входить у 'worked' (денна норма не збивається).
  // 'ніч-12' (Ніч 20-12): ніч, що затягнулась до 12:00 — +4 год за ДЕННОЮ ставкою (ціна дня / 10 за годину)
  const NIGHT_EXTRA_HOURS = { 'ніч': 0, 'ніч-12': 4 };
  let nightShifts = 0, nightP1 = 0, nightP2 = 0, nightExtraH = 0;
  entries.forEach(e => {
    if (!(e.status in NIGHT_EXTRA_HOURS)) return;
    nightShifts += 1;
    nightExtraH += NIGHT_EXTRA_HOURS[e.status];
    if (parseInt(String(e.entry_date).slice(8, 10)) <= 15) nightP1 += 1; else nightP2 += 1;
  });
  const nightExtraPay = Math.round(nightExtraH * dayPrice / 10 * 100) / 100;
  const nightPay = Math.round((nightShifts * 2 * dayPrice + nightExtraPay) * 100) / 100;

  // корегування (зі знаком): сума всіх рядків
  const adjList = adjustments || [];
  const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);

  // Новачок → відпрацьовані дні × ціна дня. Флет-оклад → завжди повна ставка.
  // Решта → оклад ± різниця днів.
  const flatOtPay = 0;
  const total = (isFlatOklad
    ? (base + adjTotal + flatOtPay)
    : isNewStaff
      ? (worked * dayPrice + adjTotal + otPay)
      : (base + dayAdjust + adjTotal + otPay)) + nightPay;
  // Ставочники (адмінка, логістика, бухгалтерія, навчання, керівництво):
  //   Виплата 1 = АВАНС (15-те число поточного місяця) = половина окладу
  //   Виплата 2 = залишок ставки + допки (1-ше число наступного місяця)
  //   Аванс не може перевищувати підсумок (щоб виплата 2 не була від'ємною).
  let payout1, payout2;
  if (isNewStaff) {
    // Новачок: аванс 15-го рахуємо ЗА ФАКТОМ відпрацьованих днів періоду
    // 1-14, а не половиною окладу — інакше, якщо людина вийшла вже після
    // 15-го, ЦІЛА її зарплата (за дні 18-30, напр.) помилково потрапляла б
    // у виплату "15-те", хоча по факту вона має піти в "1-ше наст.".
    // Ставочники-новачки: аванс рахується з 1-го по 15-те ВКЛЮЧНО
    // (а не 1–14, як у відрядників/гарячих).
    const _last = new Date(y, m, 0).getDate();
    const _mm = String(m).padStart(2, '0');
    const p1 = { from: `${y}-${_mm}-01`, to: `${y}-${_mm}-15` };
    const p2 = { from: `${y}-${_mm}-16`, to: `${y}-${_mm}-${String(_last).padStart(2, '0')}` };
    let worked1 = 0, worked2 = 0;
    entries.forEach(e => {
      if (!isWorkStatus(e.status)) return;
      if (e.entry_date >= p1.from && e.entry_date <= p1.to) worked1 += 1;
      else if (e.entry_date >= p2.from && e.entry_date <= p2.to) worked2 += 1;
    });
    payout1 = worked1 * dayPrice + nightP1 * 2 * dayPrice;
    payout2 = worked2 * dayPrice + adjTotal + otPay + nightP2 * 2 * dayPrice + nightExtraPay;
  } else {
    payout1 = base / 2;                      // аванс 15-го
    if (payout1 > total) payout1 = Math.max(0, total);
    payout2 = Math.max(0, total - payout1); // залишок 1-го наст. місяця
  }

  if (employeeId && SINGLE_PAYOUT_IDS.includes(employeeId)) {
    payout1 = 0;
    payout2 = total;
  }

  return {
    scheme_type: 'fixed_rate',
    norm_type: normType,
    base_rate: base,
    day_price: dayPrice,
    target_days: targetDays,
    worked_days: worked,
    // флет-оклад — day_adjust/diff_days не впливають на суму, тож у
    // деталізації/breakdown теж не показуємо "Переробку"/"Недопрацьовано"
    diff_days: isFlatOklad ? 0 : diff,
    day_adjust: isFlatOklad ? 0 : dayAdjust,
    adj_total: adjTotal,
    ot_hours: otHours,
    ot_pay: otPay,
    night_shifts: nightShifts,
    night_extra_hours: nightExtraH,
    night_pay: nightPay,
    adjustments: adjList,
    total,
    payout1,
    payout2,
    pay_schedule: 'staff',   // аванс 15-го, залишок 1-го наст. місяця
    advance: payout1,
    remainder: payout2,
  };
}

// ═══════════════════════════════════════════════════════════
// ДЕТАЛІЗАЦІЯ ЗП: розбити готовий рядок /api/finance на компоненти
// (ставка, кожен бонус окремо, корегування) — не чіпає total/payout1/payout2,
// лише читає вже пораховані поля з рядка.
// Повертає { components, adjustments, all } — components = ставка/бонуси
// по типу схеми, adjustments = ручні корегування (salary_adjustments) окремо,
// all = components.concat(adjustments) — зручно для суцільного списку в UI.
// Нулі й undefined пропускаються.
// ═══════════════════════════════════════════════════════════
function buildBreakdown(r) {
  const items = [];
  const push = (label, amount) => {
    if (amount === undefined || amount === null) return;
    const v = parseFloat(amount) || 0;
    if (v !== 0) items.push({ label, amount: v });
  };

  switch (r.scheme_type) {
    case 'fixed_rate':
      if (r.is_scheme_transition) {
        // мітка навмисно містить "Ставка" (без "Фасовка"/"Упаковка" окремою
        // категорією) — щоб у "Деталізації фонду" по відділу Склад це
        // рахувалось як звичайна ставка, а не губилось/потрапляло в "Допки"
        push('Ставка (відрядна до переходу)', r.piece_total);
        push('Оклад за відпрац. дні (з дати переходу)', r.day_adjust);
      } else {
        push('Оклад', r.base_rate);
        push(r.diff_days >= 0 ? 'Переробка' : 'Недопрацьовано', r.day_adjust);
        if (r.ot_pay) push(`Переробка (${r.ot_hours} год.)`, r.ot_pay);
        if (r.night_pay) push(`Ніч (${r.night_shifts} зм. × 2 ціни дня${r.night_extra_hours?` + ${r.night_extra_hours} год. до 12:00`:''})`, r.night_pay);
      }
      break;
    case 'warehouse_hybrid':
      push('Фікс (оклад ± переробка)', r.fix_total);
      push(WAREHOUSE_PACK_HYBRID_IDS.includes(r.employee_id) ? 'Упаковка' : 'Фасовка (скло/пластик)', r.piece_total);
      break;
    case 'piece_warehouse':
      push('Упаковка', r.pack_total);
      push('Фасовка', r.fas_total);
      push('Вихід', r.exit_total);
      break;
    case 'hourly':
      push('Години × ставка', r.hour_pay);
      break;
    case 'hourly_fixed':
      push('Фікс', r.fixed_amount);
      push('Години × ставка', r.hour_pay);
      break;
    case 'shift_rate':
      push('Ставка за зміни', r.shift_pay);
      break;
    case 'hot': {
      const p1 = r.period1 || {}, p2 = r.period2 || {};
      push('Ставка (1-14)', p1.rate);
      push('ОФІС1345 % (1-14)', p1.pay_office);
      push('Паста % (1-14)', p1.pay_pasta);
      push('ОФІС2 % (1-14)', p1.pay_office2);
      push('Акція230 % (1-14)', p1.pay_action);
      push('Акція 998 % (1-14)', p1.pay_a998);
      push('Акція 975 % (1-14)', p1.pay_a975);
      push('Акція 1149 % (1-14)', p1.pay_a1149);
      push('ШІ виплата % (1-14)', p1.pay_ai);
      push('Доплата (1-14)', p1.bonus);
      push('Штраф (1-14)', p1.penalty ? -p1.penalty : 0);
      push('Ставка (15-кінець)', p2.rate);
      push('ОФІС1345 % (15-кінець)', p2.pay_office);
      push('Паста % (15-кінець)', p2.pay_pasta);
      push('ОФІС2 % (15-кінець)', p2.pay_office2);
      push('Акція230 % (15-кінець)', p2.pay_action);
      push('Акція 998 % (15-кінець)', p2.pay_a998);
      push('Акція 975 % (15-кінець)', p2.pay_a975);
      push('Акція 1149 % (15-кінець)', p2.pay_a1149);
      push('ШІ виплата % (15-кінець)', p2.pay_ai);
      push('Доплата (15-кінець)', p2.bonus);
      push('Штраф (15-кінець)', p2.penalty ? -p2.penalty : 0);
      break;
    }
    case 'ai_caller':
    case 'ops_manager': {
      const p1 = r.period1 || {}, p2 = r.period2 || {};
      push('Ставка (1-14)', p1.rate);
      push('Замовлення ІІ % (1-14)', p1.pay_orders);
      push('Ставка (15-кінець)', p2.rate);
      push('Замовлення ІІ % (15-кінець)', p2.pay_orders);
      push('Фікс за проблемні посилки (15-кінець)', p2.fix);
      push('Командна премія (15-кінець)', p2.team_bonus_pay);
      break;
    }
    case 'rop':
      push('Ставка', r.rate);
      push('KPI (СРЧ + апрув)', r.pay_kpi);
      push('Бонус за план', r.pay_plan);
      push('% з особистих замовлень', r.pay_own);
      push('ШІ виплата %', r.pay_ai);
      push('Доплата', r.bonus);
      push('Штраф', r.penalty ? -r.penalty : 0);
      break;
    case 'percent_plan':
    case 'orders_count':
      if (r.advance_stage) {
        push('Аванс', r.advance);
        break;
      }
      push('Ставка', r.rate);
      push(`% від обороту (${r.bonus_pct}%)`, r.bonus);
      push('Переробка', r.overtime);
      push('Навчання', r.train_pay);
      push('Доплата', r.senior_bonus);
      push('Штраф', r.penalty ? -r.penalty : 0);
      break;
    case 'mentor':
      push('Оклад (± переробка)', r.fix_total);
      push('Бонус за якість тесту', r.quality_bonus);
      push('Бонус за ІЕ групи', r.ie_bonus);
      push(`Бонус за кількість випущених (${r.grads_count || 0})`, r.count_bonus);
      break;
    case 'recruiter':
      push('Оклад (± переробка)', r.fix_total);
      push('Кандидати на навчання', r.train_bonus);
      push('Кандидати у продажі', r.sales_bonus);
      push('Адмін-доплата', r.admin_bonus);
      break;
    case 'hot_cold':
      push(`Холодка ${r.cold_pct}% від ${r.cold_sum}`, r.total);
      break;
    case 'retail_v2':
      push('Оклад', r.base_rate);
      push('Середній чек', r.avg_check_ok ? 2000 : 0);
      push('К-сть дзвінків', r.calls_ok ? 2000 : 0);
      push('Аппрув', r.approval_ok ? 2000 : 0);
      push(`Бонус за план (${r.pct}%)`, r.bonus2);
      push('Штраф за повернення', r.return_penalty ? -r.return_penalty : 0);
      push('Доплата', r.bonus_manual);
      push('Штраф', r.penalty ? -r.penalty : 0);
      break;
    // РЗПК-роздріб: computeRetailSalary повертає scheme_type = retail_v2_legacy /
    // retail_v2_newcomer / retail_v2_grade — раніше для них деталізації не було
    case 'retail_v2_legacy':
    case 'retail_v2_newcomer':
    case 'retail_v2_grade':
      push('Оклад', r.base_rate);
      push(`Бонус 1 — показники (${r.indicators_count || 0} з 3)`, r.bonus1);
      push(`Бонус за план (${r.pct}%)`, r.bonus2);
      push('Штраф за повернення', r.return_penalty ? -r.return_penalty : 0);
      push('Доплата', r.bonus_manual);
      push('Штраф', r.penalty ? -r.penalty : 0);
      push(`Переробка (${r.overtime_days} дн.)`, r.overtime_bonus);
      if (r.train_pay) push(`Навчання (${r.train_days} дн. × ${TRAIN_DAY_PAY})`, r.train_pay);
      break;
    case 'teamlead_retail':
      push('Ставка', r.base_rate);
      push(`Бонус за план відділу (${r.bonus_rate}%)`, r.bonus);
      push('Доплата', r.bonus_manual);
      push('Штраф', r.penalty ? -r.penalty : 0);
      break;
    case 'teamlead_mo':
      push('Ставка', r.base_rate);
      push(`Бонус за повернутих клієнтів (${r.returned_clients})`, r.bonus);
      push('5% від особистого обороту (1-ше)', r.own_bonus);
      push('Доплата', r.bonus_manual);
      push('Штраф', r.penalty ? -r.penalty : 0);
      push(`Переробка (${r.overtime_days} дн.)`, r.overtime_bonus);
      break;
    case 'mo_manager':
      push('Оклад', r.base_rate);
      push(`Доплата за маржу (${r.margin_bonus_pct}%)`, r.margin_bonus);
      push(`Доплата за нових клієнтів (${r.new_clients_count})`, r.client_bonus);
      push('Доплата', r.bonus_manual);
      push('Штраф', r.penalty ? -r.penalty : 0);
      push(`Переробка (${r.overtime_days} дн.)`, r.overtime_bonus);
      break;
    case 'b2b_manager':
      push('Оклад', r.base_rate);
      push(`Доплата за маржу (${r.margin_bonus_pct}%)`, r.margin_bonus);
      push('Доплата за оборот з реселерами', r.turnover_bonus);
      push(`Доплата за нових реселерів (${r.new_resellers_count})`, r.reseller_bonus);
      push('Доплата', r.bonus_manual);
      push('Штраф', r.penalty ? -r.penalty : 0);
      push(`Переробка (${r.overtime_days} дн.)`, r.overtime_bonus);
      break;
    default:
      break;
  }

  const adjItems = [];
  (r.adjustments || []).forEach(a => {
    const amount = parseFloat(a.amount) || 0;
    if (amount === 0) return;
    adjItems.push({ label: a.comment || a.type || 'Корегування', amount });
  });

  return { components: items, adjustments: adjItems, all: items.concat(adjItems) };
}

// ═══════════════════════════════════════════════════════════
// СТАТУС ВИПЛАТ (для бухгалтера): галочка «виплачено» + ручна сума
// payout_no: 1 = перша виплата (аванс), 2 = друга (залишок)
// amount_override: якщо задано — використовується замість розрахованої
// ═══════════════════════════════════════════════════════════
app.get('/api/payout-status', requireFinance, async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    res.json(await q(
      `SELECT * FROM payout_status WHERE calc_year=$1 AND calc_month=$2`, [y, m]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/payout-status', requireFinance, async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, payout_no, paid, comment } = req.body;
    const overrideProvided = Object.prototype.hasOwnProperty.call(req.body, 'amount_override');
    const overrideVal = (req.body.amount_override === '' || req.body.amount_override == null) ? null : req.body.amount_override;

    // якщо виплата вже позначена «виплачено» — сума заблокована від редагування,
    // поки хтось явно не зніме галочку (paid=false) в цьому ж запиті
    if (overrideProvided) {
      const existing = await q(
        `SELECT paid FROM payout_status WHERE employee_id=$1 AND calc_year=$2 AND calc_month=$3 AND payout_no=$4`,
        [employee_id, calc_year, calc_month, payout_no]
      );
      if (existing.length && existing[0].paid && paid === true) {
        return res.status(403).json({ error: 'Сума заблокована — спочатку зніміть галочку "виплачено", щоб редагувати' });
      }
    }

    const rows = await q(
      `INSERT INTO payout_status (employee_id, calc_year, calc_month, payout_no, paid, amount_override, paid_at, comment, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $5 THEN NOW() ELSE NULL END, $7, NOW())
       ON CONFLICT (employee_id, calc_year, calc_month, payout_no)
       DO UPDATE SET paid=$5,
                     amount_override = CASE WHEN $8 THEN $6 ELSE payout_status.amount_override END,
                     paid_at = CASE WHEN $5 THEN COALESCE(payout_status.paid_at, NOW()) ELSE NULL END,
                     comment=$7, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, payout_no,
       paid === true, overrideVal, comment || null, overrideProvided]
    );

    // ═══ АВТОПЕРЕНЕСЕННЯ НЕДОПЛАТИ ═══
    // Коли позначають ДРУГУ виплату (payout_no=2) як "виплачено" — звіряємо
    // скільки реально видали (з урахуванням override на обох виплатах) із тим,
    // скільки мало бути за розрахунком. Якщо видали менше — різницю автоматично
    // додаємо корегуванням на НАСТУПНИЙ місяць (щоб не забути доплатити).
    // Захист від дублю: перевіряємо, чи вже є таке перенесення (мітка [carry:y-m]).
    // ВИМКНЕНО: автоперенесення недоплати більше не створює корегування на наступний місяць
    // (щоб не плодити дублі ручних правок). Увімкнути — змінити на true.
    const AUTO_CARRY_SHORTFALL = false;
    let carryForward = null;
    if (AUTO_CARRY_SHORTFALL && payout_no === 2 && paid === true) {
      try {
        const allRows = await computeFinanceRows(parseInt(calc_year), parseInt(calc_month));
        const empRow = allRows.find(r => r.employee_id === parseInt(employee_id));
        if (empRow && empRow.total != null) {
          const psRows = await q(
            `SELECT payout_no, amount_override FROM payout_status WHERE employee_id=$1 AND calc_year=$2 AND calc_month=$3`,
            [employee_id, calc_year, calc_month]
          );
          const ov1 = psRows.find(p => p.payout_no === 1)?.amount_override;
          const ov2 = psRows.find(p => p.payout_no === 2)?.amount_override;
          const paidActual = (ov1 != null ? parseFloat(ov1) : (empRow.payout1 || 0))
                            + (ov2 != null ? parseFloat(ov2) : (empRow.payout2 || 0));
          // Порівнюємо з РОЗРАХОВАНОЮ сумою двох щомісячних виплат (payout1+payout2),
          // а НЕ з r.total — для схем типу warehouse_hybrid total навмисно включає
          // фасовку (вона рахується й виплачується окремо щотижня в "Склад по
          // тижнях"), тож звірка з total завжди хибно показувала б недоплату
          // рівно на суму фасовки.
          const shouldHavePaid = (empRow.payout1 || 0) + (empRow.payout2 || 0);
          const shortfall = Math.round((shouldHavePaid - paidActual) * 100) / 100;
          if (shortfall > 1) {
            let ny = parseInt(calc_year), nm = parseInt(calc_month) + 1;
            if (nm > 12) { nm = 1; ny++; }
            const marker = `[carry:${calc_year}-${calc_month}]`;
            const dup = await q(
              `SELECT 1 FROM salary_adjustments WHERE employee_id=$1 AND calc_year=$2 AND calc_month=$3 AND comment LIKE $4`,
              [employee_id, ny, nm, `%${marker}%`]
            );
            if (!dup.length) {
              await q(
                `INSERT INTO salary_adjustments (employee_id, calc_year, calc_month, type, amount, comment)
                 VALUES ($1,$2,$3,$4,$5,$6)`,
                [employee_id, ny, nm, 'доплата', shortfall,
                 `Автоперенесення недоплати за ${calc_month}.${calc_year} ${marker}`]
              );
              carryForward = { amount: shortfall, year: ny, month: nm };
            }
          }
        }
      } catch (carryErr) {
        console.error('Автоперенесення недоплати — помилка (ігнорується):', carryErr.message);
      }
    }

    res.json({ ...rows[0], carry_forward: carryForward });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ═══════════════════════════════════════════════════════════
// ЖОВТА ГАЛОЧКА «ПЕРЕВІРЕНО КЕРІВНИКОМ» — ставить будь-хто з
// доступом до фінансів цього відділу (не обов'язково бухгалтер).
// Окремо від зеленої «виплачено» (payout_status, ставить бухгалтер).
// ═══════════════════════════════════════════════════════════
app.get('/api/payout-review-status', requireFinance, async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    res.json(await q(
      `SELECT * FROM payout_review_status WHERE calc_year=$1 AND calc_month=$2`, [y, m]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/payout-review-status', requireFinance, async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, payout_no, reviewed } = req.body;
    const empRow = await q(`SELECT d.code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.id=$1`, [employee_id]);
    if (empRow.length && !canDept(req.user, empRow[0].code))
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    const rows = await q(
      `INSERT INTO payout_review_status (employee_id, calc_year, calc_month, payout_no, reviewed, reviewed_by, reviewed_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $5 THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (employee_id, calc_year, calc_month, payout_no)
       DO UPDATE SET reviewed=$5, reviewed_by=$6,
                     reviewed_at = CASE WHEN $5 THEN NOW() ELSE NULL END,
                     updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, payout_no, reviewed === true, req.user.full_name]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ═══════════════════════════════════════════════════════════
// СТАТУС «ВИДАНО В КОНВЕРТІ» для корегувань (готівкою, окремо від
// основних виплат) — один прапорець на співробітника/місяць
// (корегувань може бути кілька рядків, але позначаємо сумарно).
// ═══════════════════════════════════════════════════════════
app.put('/api/correction-payout-status', requireFinance, async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, paid } = req.body;
    const rows = await q(
      `INSERT INTO correction_payout_status (employee_id, calc_year, calc_month, paid, paid_at, updated_at)
       VALUES ($1,$2,$3,$4, CASE WHEN $4 THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET paid=$4, paid_at = CASE WHEN $4 THEN COALESCE(correction_payout_status.paid_at, NOW()) ELSE NULL END, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, paid === true]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// ГАРЯЧІ ПРОДАЖІ — суми по категоріях за період (вводить РОП)
// period_no: 1 = 1-14 (виплата 15-го), 2 = 15-кінець (виплата 1-го)
// ═══════════════════════════════════════════════════════════
app.get('/api/salary-period', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM salary_period WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/salary-period', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, period_no,
            sum_office, sum_pasta, sum_office2, sum_action, srch_action,
            sum_a998, sum_a975, sum_a1149, sum_ai,
            bonus, penalty, note } = req.body;
    const rows = await q(
      `INSERT INTO salary_period (employee_id, calc_year, calc_month, period_no,
         sum_office, sum_pasta, sum_office2, sum_action, srch_action, bonus, penalty, note,
         sum_a998, sum_a975, sum_a1149, sum_ai, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month, period_no)
       DO UPDATE SET sum_office=$5, sum_pasta=$6, sum_office2=$7, sum_action=$8,
                     srch_action=$9, bonus=$10, penalty=$11, note=$12,
                     sum_a998=$13, sum_a975=$14, sum_a1149=$15, sum_ai=$16, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, period_no,
       sum_office||0, sum_pasta||0, sum_office2||0, sum_action||0, srch_action||0,
       bonus||0, penalty||0, note||null,
       sum_a998||0, sum_a975||0, sum_a1149||0, sum_ai||0]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
 // ── Менеджер ІІ-прозвону: замовлення N по періодах ──
app.get('/api/ai-caller-orders', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const y = parseInt(req.query.year), m = parseInt(req.query.month);
    const params = [y, m]; let sql = `SELECT * FROM ai_caller_orders WHERE calc_year=$1 AND calc_month=$2`;
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/ai-caller-orders', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, period_no, orders, note, team_bonus } = req.body;
    // team_bonus (командна премія) — лише з period 2; null = не чіпати наявне значення
    const tb = (team_bonus === undefined || team_bonus === null || team_bonus === '') ? null : (parseFloat(team_bonus) || 0);
    const rows = await q(
      `INSERT INTO ai_caller_orders (employee_id, calc_year, calc_month, period_no, orders, note, team_bonus, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,0),NOW())
       ON CONFLICT (employee_id, calc_year, calc_month, period_no)
       DO UPDATE SET orders=$5, note=$6, team_bonus=COALESCE($7, ai_caller_orders.team_bonus), updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, period_no, parseFloat(orders) || 0, note || null, tb]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Розрахунок для картки ІІ-прозвону (бере готовий рядок з Фінансів)
app.get('/api/ai-caller-calc', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const id = parseInt(req.query.employee_id), y = parseInt(req.query.year), m = parseInt(req.query.month);
    const rows = await computeFinanceRows(y, m);
    res.json(rows.find(r => r.employee_id === id && ['ai_caller', 'ops_manager'].includes(r.scheme_type)) || null);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Легкий розрахунок гарячих продажів для картки співробітника
// (доступно всім, хто має can_salary на відділ hot — не потребує can_finance)
app.get('/api/hot-calc', requireAuth, async (req, res) => {
  try {
    const employeeId = parseInt(req.query.employee_id);
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    const empRows = await q(
      `SELECT e.id, e.name, e.start_date, d.code AS dept_code
       FROM employees e JOIN departments d ON d.id = e.department_id
       WHERE e.id = $1`, [employeeId]);
    const emp = empRows[0];
    if (!emp) return res.status(404).json({ error: 'Співробітник не знайдений' });
    if (!canDept(req.user, emp.dept_code)) return res.status(403).json({ error: 'Немає доступу' });

    const isInsta = isDirectManagerName(emp.name);
    const last = new Date(y, m, 0).getDate();
    const sched = await q(
      `SELECT entry_date, status FROM schedule_entries WHERE employee_id=$1 AND entry_date >= $2 AND entry_date <= $3`,
      [employeeId, `${y}-${String(m).padStart(2,'0')}-01`, `${y}-${String(m).padStart(2,'0')}-${String(last).padStart(2,'0')}`]);
    const savedList = sched.map(r => ({
      entry_date: r.entry_date.toISOString ? r.entry_date.toISOString().slice(0,10) : String(r.entry_date).slice(0,10),
      status: r.status
    }));
    const monthEntries = buildMonthEntries(y, m, savedList, emp.dept_code, emp.name, emp.start_date);

    const pRows = await q(`SELECT * FROM salary_period WHERE employee_id=$1 AND calc_year=$2 AND calc_month=$3`, [employeeId, y, m]);
    const ps = {}; pRows.forEach(r => { ps[r.period_no] = r; });

    const r1 = periodRange(y, m, 1), r2 = periodRange(y, m, 2);
    const ent1 = monthEntries.filter(e => e.entry_date >= r1.from && e.entry_date <= r1.to);
    const ent2 = monthEntries.filter(e => e.entry_date >= r2.from && e.entry_date <= r2.to);
    const c1 = computeHotPeriod(ent1, ps[1], isInsta, `${y}-${String(m).padStart(2,'0')}`);
    const c2 = computeHotPeriod(ent2, ps[2], isInsta, `${y}-${String(m).padStart(2,'0')}`);
    res.json({ period1: c1, period2: c2 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── РОП: дані мотивації (вводить РОП або комерційний директор) ──
app.get('/api/rop-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM rop_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

pool.query(`ALTER TABLE rop_salary ADD COLUMN IF NOT EXISTS own_ai NUMERIC DEFAULT 0`)
  .catch(e => console.error('rop_salary.own_ai:', e.message));
app.put('/api/rop-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, plan_target, plan_fact,
            srch_ok, apr_ok, own_sum, own_hot, own_cold, own_ai, bonus, penalty, note, margin_ok } = req.body;
    const empRow = await q(`SELECT d.code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.id=$1`, [employee_id]);
    if (empRow.length && !canDept(req.user, empRow[0].code))
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    const rows = await q(
      `INSERT INTO rop_salary (employee_id, calc_year, calc_month, plan_target, plan_fact,
         srch_ok, apr_ok, own_sum, own_hot, own_cold, bonus, penalty, note, margin_ok, own_ai, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET plan_target=$4, plan_fact=$5, srch_ok=$6, apr_ok=$7,
                     own_sum=$8, own_hot=$9, own_cold=$10, bonus=$11, penalty=$12,
                     note=$13, margin_ok=$14, own_ai=$15, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, plan_target||0, plan_fact||0,
       srch_ok===true, apr_ok===true, own_sum||0, own_hot||0, own_cold||0,
       bonus||0, penalty||0, note||null, margin_ok===true, own_ai||0]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// — Наставник: середній бал тесту + ІЕ групи —
app.get('/api/mentor-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM mentor_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/mentor-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, avg_score, group_ie, grads_count } = req.body;
    const empRow = await q(`SELECT d.code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.id=$1`, [employee_id]);
    if (empRow.length && !canDept(req.user, empRow[0].code))
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    const rows = await q(
      `INSERT INTO mentor_salary (employee_id, calc_year, calc_month, avg_score, group_ie, grads_count, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET avg_score=$4, group_ie=$5, grads_count=$6, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, avg_score||0, group_ie||0, parseInt(grads_count)||0]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// — Рекрутер (Саєнко Аліна): кандидати на навчання/продажі + доплата адмін —
app.get('/api/recruiter-salary', async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM recruiter_salary WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (req.query.employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(req.query.employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/recruiter-salary', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, train_candidates, sales_candidates, admin_bonus } = req.body;
    const empRow = await q(`SELECT d.code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.id=$1`, [employee_id]);
    if (empRow.length && !canDept(req.user, empRow[0].code))
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    const rows = await q(
      `INSERT INTO recruiter_salary (employee_id, calc_year, calc_month, train_candidates, sales_candidates, admin_bonus, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET train_candidates=$4, sales_candidates=$5, admin_bonus=$6, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, train_candidates||0, sales_candidates||0, admin_bonus||0]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// GET /api/finance?year=2026&month=9[&dept=admin]
// Повертає порахований підсумок ЗП по кожному ставочнику + агрегати по відділах
// ═══════════════════════════════════════════════════════════
// Побудова рядків фінансового розрахунку за місяць (усі схеми ЗП,
// з деталізацією по компонентах). Використовується і в /api/finance,
// і в /api/export/salary — щоб суми в дашборді й в експорті завжди
// збігались (одна логіка розрахунку, не дублюємо формули).
// ═══════════════════════════════════════════════════════════
async function computeFinanceRows(y, m, dept) {
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = new Date(y, m, 0).toISOString().slice(0,10);

    // всі активні співробітники зі схемою fixed_rate
    const effDeptCode2 = `(CASE WHEN e.dept_transfer_date IS NOT NULL AND $2 < e.dept_transfer_date THEN pd.code ELSE d.code END)`;
    const gradeYm = `${parseInt(y)}-${String(parseInt(m)).padStart(2, '0')}`;
    let empSql = `SELECT e.id, e.name, ${gradeAtSql(`'${gradeYm}'`)} AS level, e.role, e.start_date, e.custom_rop_rate, e.role_teamlead_since, e.prev_role,
                         (CASE WHEN e.dept_transfer_date IS NOT NULL AND $2 < e.dept_transfer_date THEN pd.id ELSE d.id END) AS dept_id,
                         ${effDeptCode2} AS dept_code,
                         (CASE WHEN e.dept_transfer_date IS NOT NULL AND $2 < e.dept_transfer_date THEN pd.name ELSE d.name END) AS dept_name,
                         (CASE WHEN e.dept_transfer_date IS NOT NULL AND $2 < e.dept_transfer_date THEN e.prev_team ELSE e.team END) AS team,
                         (CASE WHEN s.scheme_type_change_date IS NOT NULL AND $2 < s.scheme_type_change_date THEN s.prev_scheme_type ELSE s.scheme_type END) AS scheme_type,
                         s.scheme_type AS raw_scheme_type, s.prev_scheme_type AS raw_prev_scheme_type, s.scheme_type_change_date AS raw_scheme_type_change_date,
                         (CASE WHEN s.rate_change_date IS NOT NULL AND $2 < s.rate_change_date THEN s.prev_base_rate ELSE s.base_rate END) AS base_rate,
                         s.base_rate AS raw_base_rate, s.prev_base_rate AS raw_prev_base_rate, s.rate_change_date AS raw_rate_change_date,
                         s.norm_days, s.norm_type, s.fixed_amount,
                         s.prev_fixed_amount AS raw_prev_fixed_amount, s.fixed_amount_change_date AS raw_fixed_amount_change_date,
                         (SELECT MAX(se3.entry_date) FROM schedule_entries se3
                          WHERE se3.employee_id = e.id AND se3.status = '-') AS fired_date
                  FROM employees e
                  JOIN departments d ON d.id = e.department_id
                  LEFT JOIN departments pd ON pd.id = e.prev_department_id
                  LEFT JOIN salary_schemes s ON s.employee_id = e.id
                  WHERE (e.start_date IS NULL OR e.start_date <= $2)
                    AND (e.is_active = true OR EXISTS (
                    SELECT 1 FROM schedule_entries se2
                    WHERE se2.employee_id = e.id AND se2.entry_date BETWEEN $1 AND $2
                  AND se2.status IS NOT NULL AND se2.status NOT IN ('', '-', 'звіл.', 'звіл', 'вих')
              ))`;
    const params = [start, end];
    if (dept) { empSql += ` AND ${effDeptCode2} = $${params.length + 1}`; params.push(dept); }
    empSql += ` ORDER BY d.id, e.name`;
    let emps = await q(empSql, params);
    // звільнений (fired_date) — видимий у Фінансах до місяця звільнення
    // ВКЛЮЧНО, з наступного місяця приховується (навіть якщо is_active
    // ще не переключили на false — та сама логіка, що й у графіку)
    const curYm = `${y}-${String(m).padStart(2,'0')}`;
    emps = emps.filter(emp => {
      if (!emp.fired_date) return true;
      const firedYm = (emp.fired_date.toISOString ? emp.fired_date.toISOString() : String(emp.fired_date)).slice(0, 7);
      return firedYm >= curYm;
    });

    // ── ГРАФІК СТАВОК (salary_rate_schedule) — підтримка ДЕКІЛЬКОХ
    // послідовних підвищень ставки поспіль (на відміну від prev_base_rate/
    // rate_change_date, який тримає лише ОДИН перехід). Для кожного
    // співробітника, у якого є хоч один рядок у цій таблиці, обираємо
    // ставку з НАЙПІЗНІШОЮ effective_date <= кінець поточного місяця.
    // Якщо підходящого рядка нема (місяць раніше першої запланованої дати) —
    // падаємо назад на emp.base_rate (уже вирішений через rate_change_date/
    // scheme_type_change_date вище — звичайна логіка одного переходу).
    let scheduleRows = [];
    try {
      scheduleRows = await q(
        `SELECT employee_id, effective_date, base_rate FROM salary_rate_schedule ORDER BY employee_id, effective_date`);
    } catch (e) { scheduleRows = []; }
    const scheduleByEmp = {};
    scheduleRows.forEach(r => { (scheduleByEmp[r.employee_id] = scheduleByEmp[r.employee_id] || []).push(r); });
    emps.forEach(emp => {
      const sched = scheduleByEmp[emp.id];
      if (!sched || !sched.length) return;
      let best = null;
      sched.forEach(s => {
        const ed = ymd(s.effective_date);
        if (ed <= end && (!best || ed > best.ed)) best = { ed, base_rate: parseFloat(s.base_rate) || 0 };
      });
      if (best) emp.base_rate = best.base_rate;
    });

    // графік за місяць
    const sched = await q(
      `SELECT se.employee_id, se.entry_date, se.status
       FROM schedule_entries se
       JOIN employees e ON e.id = se.employee_id
       WHERE se.entry_date BETWEEN $1 AND $2 AND e.is_active = true`,
      [start, end]
    );
    const schedByEmp = {};
    sched.forEach(r => {
      (schedByEmp[r.employee_id] = schedByEmp[r.employee_id] || [])
        .push({ entry_date: r.entry_date.toISOString ? r.entry_date.toISOString().slice(0,10) : String(r.entry_date).slice(0,10), status: r.status });
    });

    // хто мав реальні робочі дні ДО цього місяця (для визначення "перший місяць")
    const priorRows = await q(
      `SELECT DISTINCT se.employee_id
       FROM schedule_entries se
       JOIN employees e ON e.id = se.employee_id
       WHERE se.entry_date < $1 AND e.is_active = true
         AND se.status IS NOT NULL AND se.status <> '' AND se.status <> '-'`,
      [start]
    );
    const hadPrior = new Set(priorRows.map(r => r.employee_id));

    // Перша РЕАЛЬНА робоча зміна (не навчання) — від неї рахуємо «перші 2 місяці» новачка:
    // якщо людина прийнята 30.09 і в вересні було лише навчання, то 2 місяці = жовтень і листопад.
    const firstWorkRows = await q(
      `SELECT se.employee_id, MIN(se.entry_date) AS first_work
       FROM schedule_entries se
       WHERE se.status ~ '^[0-9]' OR se.status IN ('удаленка','запізн','відробіт')
       GROUP BY se.employee_id`
    );
    const firstWorkByEmp = {};
    firstWorkRows.forEach(r => {
      firstWorkByEmp[r.employee_id] = r.first_work.toISOString ? r.first_work.toISOString().slice(0, 10) : String(r.first_work).slice(0, 10);
    });
    const effStart = emp => {
      const sd = emp.start_date ? (emp.start_date.toISOString ? emp.start_date.toISOString().slice(0, 10) : String(emp.start_date).slice(0, 10)) : null;
      const fw = firstWorkByEmp[emp.id] || null;
      // пізніша з двох; але якщо перший робочий день лише на 1–3 дні пізніше дати прийому
      // (прийнятий 30.09, перша зміна 01.10) — місяць прийому рахуємо за датою прийому (РОП, 14.12.2026)
      if (sd && fw) {
        const gap = (Date.parse(fw) - Date.parse(sd)) / 86400000;
        if (gap > 0 && gap <= 3) return sd;
        return fw > sd ? fw : sd;
      }
      return sd || fw;
    };

    // збережені ручні дані (премія/штраф)
    const sal = await q(
      `SELECT * FROM salary_calc WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    const salByEmp = {};
    sal.forEach(s => { salByEmp[s.employee_id] = s; });

    // корегування ЗП за місяць
    const adjs = await q(
      `SELECT * FROM salary_adjustments WHERE calc_year=$1 AND calc_month=$2 ORDER BY created_at`, [y, m]);
    const adjByEmp = {};
    adjs.forEach(a => { (adjByEmp[a.employee_id] = adjByEmp[a.employee_id] || []).push(a); });

    // склад — всі щоденні дані за місяць
    const whRows = await q(
      `SELECT * FROM warehouse_daily WHERE work_date BETWEEN $1 AND $2`, [start, end]);
    const whByEmp = {};
    whRows.forEach(r => { (whByEmp[r.employee_id] = whByEmp[r.employee_id] || []).push(r); });

    // склад — години вантажників
    const hrRows = await q(
      `SELECT * FROM hourly_daily WHERE work_date BETWEEN $1 AND $2`, [start, end]);
    const hrByEmp = {};
    hrRows.forEach(r => { (hrByEmp[r.employee_id] = hrByEmp[r.employee_id] || []).push(r); });

    // РОП — дані мотивації
    let ropRows = [];
    try { ropRows = await q(`SELECT * FROM rop_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { ropRows = []; }
    const ropByEmp = {};
    ropRows.forEach(r => { ropByEmp[r.employee_id] = r; });

    // Наставник — середній бал тесту / ІЕ групи
    let mentorRows = [];
    try { mentorRows = await q(`SELECT * FROM mentor_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { mentorRows = []; }
    const mentorByEmp = {};
    mentorRows.forEach(r => { mentorByEmp[r.employee_id] = r; });

    // Рекрутер — кандидати на навчання/продажі + доплата адмін
    let recruiterRows = [];
    try { recruiterRows = await q(`SELECT * FROM recruiter_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { recruiterRows = []; }
    const recruiterByEmp = {};
    recruiterRows.forEach(r => { recruiterByEmp[r.employee_id] = r; });

    // Нові формули РЗПК (з вересня 2026): тімлід роздрібу, тімлід МО/ресейл,
    // менеджер МО, менеджер B2B/реселери
    let teamleadRetailRows = [];
    try { teamleadRetailRows = await q(`SELECT * FROM teamlead_retail_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { teamleadRetailRows = []; }
    const teamleadRetailByEmp = {};
    teamleadRetailRows.forEach(r => { teamleadRetailByEmp[r.employee_id] = r; });

    let teamleadMoRows = [];
    try { teamleadMoRows = await q(`SELECT * FROM teamlead_mo_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { teamleadMoRows = []; }
    const teamleadMoByEmp = {};
    teamleadMoRows.forEach(r => { teamleadMoByEmp[r.employee_id] = r; });

    let moManagerRows = [];
    try { moManagerRows = await q(`SELECT * FROM mo_manager_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { moManagerRows = []; }
    const moManagerByEmp = {};
    moManagerRows.forEach(r => { moManagerByEmp[r.employee_id] = r; });

    let b2bManagerRows = [];
    try { b2bManagerRows = await q(`SELECT * FROM b2b_manager_salary WHERE calc_year=$1 AND calc_month=$2`, [y, m]); }
    catch (e) { b2bManagerRows = []; }
    const b2bManagerByEmp = {};
    b2bManagerRows.forEach(r => { b2bManagerByEmp[r.employee_id] = r; });
    const useRzpkNewSchemes = curYm >= RZPK_NEW_SCHEMES_CUTOVER_YM;
    // гарячі продажі — суми по періодах
    let perRows = [];
    try {
      perRows = await q(`SELECT * FROM salary_period WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    } catch (e) { perRows = []; }
    const perByEmp = {};
    perRows.forEach(p => { (perByEmp[p.employee_id] = perByEmp[p.employee_id] || {})[p.period_no] = p; });
    let aiRows = [];
    try { aiRows = await q(`SELECT * FROM ai_caller_orders WHERE calc_year=$1 AND calc_month=$2`, [y, m]); } catch (e) { aiRows = []; }
    const aiByEmp = {};
    aiRows.forEach(p => { (aiByEmp[p.employee_id] = aiByEmp[p.employee_id] || {})[p.period_no] = p; });

    // денна виручка (daily_revenue_detail) — сума за місяць по співробітнику.
    // Використовується ЛИШЕ як автозаповнення "Факт обороту" для новачків
    // (перший місяць), якщо РОП ще не вписав суму вручну в картці ЗП.
    let revRows = [];
    try {
      revRows = await q(
        `SELECT employee_id, SUM(amount) AS total FROM daily_revenue_detail
         WHERE revenue_date BETWEEN $1 AND $2
           -- суми, підтягнуті з Odoo (source='odoo'), у ЗП НЕ йдуть — лише
           -- в план/факт відділу. ЗП рахується тільки з ручних даних.
           AND COALESCE(source, 'manual') <> 'odoo'
         GROUP BY employee_id`, [start, end]);
    } catch (e) { revRows = []; }
    const revByEmp = {};
    revRows.forEach(r => { revByEmp[r.employee_id] = parseFloat(r.total) || 0; });

    // статуси виплат (галочка бухгалтера + ручні суми)
    let payStat = [];
    try {
      payStat = await q(`SELECT * FROM payout_status WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    } catch (e) { payStat = []; }   // таблиці ще нема — не падаємо
    const payByEmp = {};
    payStat.forEach(p => {
      (payByEmp[p.employee_id] = payByEmp[p.employee_id] || {})[p.payout_no] = p;
    });

    const rows = emps.map(emp => {
      // ═══ МЕНЕДЖЕР ІІ-ПРОЗВОНУ (Даніелла): ставка 25 000×зміни/22 + фікс 2 500 + 3,5×N ═══
      const isOpsMgr = emp.scheme_type === 'ops_manager' && curYm >= OPS_FROM_YM;
      if ((emp.scheme_type === 'ai_caller' && curYm >= AI_CALLER_FROM_YM) || isOpsMgr) {
        const monthEntries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        const r1 = periodRange(y, m, 1), r2 = periodRange(y, m, 2);
        const ent1 = monthEntries.filter(e => e.entry_date >= r1.from && e.entry_date <= r1.to);
        const ent2 = monthEntries.filter(e => e.entry_date >= r2.from && e.entry_date <= r2.to);
        const ao = aiByEmp[emp.id] || {};
        const shiftsMonth = countWorkAndTrain(ent1).worked + countWorkAndTrain(ent2).worked;
        const mk = (ents, no) => {
          const shifts = countWorkAndTrain(ents).worked;
          const orders = parseFloat((ao[no] || {}).orders) || 0;
          const rate = isOpsMgr
            ? Math.round(OPS_RATE_SHIFT * shifts * 100) / 100
            : Math.round(AI_CALLER_BASE * shifts / AI_CALLER_NORM * 100) / 100;
          const payOrders = Math.round(orders * (isOpsMgr ? OPS_PER_ORDER : AI_CALLER_PER_ORDER) * 100) / 100;
          const fix = (!isOpsMgr && no === 2) ? AI_CALLER_FIX : 0;
          // командна премія (ops): тариф, вписаний РОПом у період 2, × зміни місяця/22 (макс. 1)
          const tier = (isOpsMgr && no === 2) ? (parseFloat((ao[2] || {}).team_bonus) || 0) : 0;
          const teamBonusPay = tier ? Math.round(tier * Math.min(shiftsMonth, OPS_NORM) / OPS_NORM * 100) / 100 : 0;
          return { shifts, orders, rate, pay_orders: payOrders, fix, team_bonus: tier, team_bonus_pay: teamBonusPay,
                   total: rate + payOrders + fix + teamBonusPay };
        };
        const c1 = mk(ent1, 1), c2 = mk(ent2, 2);
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const total = c1.total + c2.total + adjTotal;
        // Грудень 2026 (РОП): премії/доплати (+) операційного менеджера — у виплату 15-го,
        // а мінуси (штрафи) лишаються у виплаті 1-го.
        // Для менеджера ІІ-прозвону (ai_caller, Даніелла) у грудні 2026 ще й фікс 2 500 іде у виплату 15-го.
        const adjPos = adjList.reduce((s, a) => s + Math.max(0, parseFloat(a.amount) || 0), 0);
        // Даніелла (ІІ-прозвон): премії/допки (+) — окремою колонкою «Допки (15-те, окремо)»,
        // як у лінійних керівників (РОП, 15.12.2026); штрафи (−) лишаються у виплаті 1-го.
        const useExtra = !isOpsMgr;
        const adjToP1 = (isOpsMgr && curYm === '2026-12') ? adjPos : 0;
        const fixToP1 = (!isOpsMgr && curYm === '2026-12') ? (c2.fix || 0) : 0;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: isOpsMgr ? 'ops_manager' : 'ai_caller',
          period1: c1, period2: c2,
          worked_days: c1.shifts + c2.shifts, diff_days: 0,
          base_rate: c1.rate + c2.rate,
          adj_total: adjTotal, adjustments: adjList,
          total,
          payout1: c1.total + adjToP1 + fixToP1,
          payout2: c2.total + (useExtra ? (adjTotal - adjPos) : (adjTotal - adjToP1)) - fixToP1,
          pay_schedule: 'staff',
          advance: c1.total + adjToP1 + fixToP1,
          remainder: c2.total + (useExtra ? (adjTotal - adjPos) : (adjTotal - adjToP1)) - fixToP1,
          ...(useExtra ? { bonus_extra: Math.round(adjPos * 100) / 100, leader_base: Math.round((total - adjPos) * 100) / 100 } : {}),
        };
      }
      // ═══ ПЕРЕХІД СХЕМИ ВСЕРЕДИНІ МІСЯЦЯ (напр. упаковник → комірник на
      // окладі з 15-го числа): scheme_type_change_date падає МІЖ початком
      // і кінцем поточного місяця (а не на межі місяців, як зазвичай) —
      // тоді дні ДО дати переходу рахуємо за старою схемою (відрядна:
      // упаковка/фасовка/вихід), дні З дати переходу — за окладом, але
      // ЗА ВІДПРАЦЬОВАНІ ДНІ (як новачок), а не «оклад ± різниця від 22»,
      // бо оклад належить лише за частину місяця.
      const rawChangeDate = ymd(emp.raw_scheme_type_change_date);
      const isMidMonthSchemeSwitch = rawChangeDate && rawChangeDate > start && rawChangeDate <= end;
      if (isMidMonthSchemeSwitch
          && ['piece_warehouse', 'warehouse_hybrid'].includes(emp.raw_prev_scheme_type)
          && emp.scheme_type === 'fixed_rate') {
        const whList = whByEmp[emp.id] || [];
        const oldList = whList.filter(r => ymd(r.work_date) < rawChangeDate);
        let packTotal = 0, fasTotal = 0, exitTotal = 0, oldTotal = 0;
        oldList.forEach(r => {
          const a = warehouseDayAmount(r);
          oldTotal += a.total; packTotal += a.pack; fasTotal += a.fasovka; exitTotal += a.exit;
        });
        const monthEntries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        const base = parseFloat(emp.base_rate) || 0;
        const dayPrice = base / 22;
        let workedNew = 0;
        monthEntries.forEach(e => {
          if (e.entry_date >= rawChangeDate && isWorkStatus(e.status)) workedNew += 1;
        });
        const newTotal = workedNew * dayPrice;
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const total = oldTotal + newTotal + adjTotal;
        // Відрядна частина (до переходу) НЕ йде в payout1/payout2 — вона,
        // як і фасовка у warehouse_hybrid, виплачується ОКРЕМО через "Склад
        // по тижнях" (де вже й позначається виплаченою). Показувати її ЩЕ
        // РАЗ як суму до виплати в 15-те/1-ше тут — подвійний облік. payout1
        // лишаємо null (прочерк), в payout2 — тільки оклад за нові дні.
        const payout1 = null;
        const payout2 = newTotal + adjTotal;       // 1-ше наст.: оклад за відпрац. дні + корегування
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'fixed_rate',
          is_scheme_transition: true,
          scheme_change_date: rawChangeDate,
          base_rate: base, day_price: dayPrice,
          worked_days: workedNew, target_days: null, diff_days: null, day_adjust: newTotal,
          piece_total: oldTotal, pack_total: packTotal, fas_total: fasTotal, exit_total: exitTotal,
          adj_total: adjTotal, adjustments: adjList,
          total, payout1, payout2,
          pay_schedule: 'staff',
          advance: payout1, remainder: payout2,
        };
      }
      // гібрид начальника складу: фікс (як логісти, 40000/22) + фасовка (скло/пластик) + корегування
      if (emp.scheme_type === 'warehouse_hybrid') {
        // фікс-частина: computeFixedRate з базою base_rate, norm_type='fixed' (норма 22)
        const monthEntries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        const fixScheme = { base_rate: emp.base_rate, norm_days: emp.norm_days || 22, norm_type: emp.norm_type || 'fixed' };
const fixCalc = computeFixedRate(fixScheme, monthEntries, salByEmp[emp.id], y, m, [], emp.start_date, emp.id); // корегування додаємо нижче окремо        // фасовка за місяць (тільки скло/пластик)
        const list = whByEmp[emp.id] || [];
        let fasTotal = 0, fasDays = 0;
        list.forEach(r => { const a = hybridVarAmount(emp.id, r); if (a > 0) { fasTotal += a; fasDays += 1; } });
        // корегування
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        // total = фікс(±дні) + фасовка + корегування (інформаційна сума за місяць)
        const base = parseFloat(emp.base_rate) || 0;
        const total = fixCalc.total + fasTotal + adjTotal;
        // виплати: ставка виплачується 2 РАЗИ НА МІСЯЦЬ (15-те + 1-ше наст.),
        // фасовка — ОКРЕМО ЩОТИЖНЯ (див. "Склад по тижнях"), тому в ці дві
        // виплати вона НЕ входить — інакше подвійний облік (тиждень + місяць)
        const payout1 = base / 2;                         // аванс 15-го — половина окладу
        const payout2 = fixCalc.total - payout1 + adjTotal; // залишок ставки (±переробка) + корегування, БЕЗ фасовки
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'warehouse_hybrid',
          norm_type: fixScheme.norm_type,
          base_rate: base,
          day_price: fixCalc.day_price,
          target_days: fixCalc.target_days,
          worked_days: fixCalc.worked_days,
          diff_days: fixCalc.diff_days,
          day_adjust: fixCalc.day_adjust,
          fix_total: fixCalc.total,
          piece_total: fasTotal,     // фасовка за місяць
          fas_days: fasDays,
          adj_total: adjTotal, adjustments: adjList,
          total, payout1, payout2,
          pay_schedule: 'staff',
          advance: payout1, remainder: payout2,
        };
      }
      // склад-відрядник: сума за днями
      if (emp.scheme_type === 'piece_warehouse') {
        const list = whByEmp[emp.id] || [];
        let whTotal = 0, packTotal = 0, fasTotal = 0, exitTotal = 0;
        list.forEach(r => {
          const a = warehouseDayAmount(r);
          whTotal += a.total; packTotal += a.pack; fasTotal += a.fasovka; exitTotal += a.exit;
        });
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const total = whTotal + adjTotal;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'piece_warehouse',
          base_rate: 0, worked_days: list.length, diff_days: 0,
          piece_total: whTotal,
          pack_total: packTotal, fas_total: fasTotal, exit_total: exitTotal,
          adj_total: adjTotal, adjustments: adjList,
          total, advance: 0, remainder: total,
        };
      }
      // вантажник: години × ставка (ПОДЕННО, з урахуванням rate_change_date
      // всередині місяця — дні до дати зміни рахуються по prev_base_rate,
      // з дати зміни включно — по новій base_rate)
      if (emp.scheme_type === 'hourly') {
        const rate = parseFloat(emp.raw_base_rate) || 150;
        const list = hrByEmp[emp.id] || [];
        let hours = 0, hourPay = 0;
        list.forEach(r => {
          const h = parseFloat(r.hours) || 0;
          const dateStr = ymd(r.work_date);
          const dayRate = hourlyRateForDay(emp.raw_base_rate, emp.raw_prev_base_rate, emp.raw_rate_change_date, dateStr);
          hours += h;
          hourPay += h * dayRate;
        });
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        // + фасовка (скло/пластик) — для вантажників, що ще й фасують (напр. Іван Безпалий, Вінниця)
        let fasTotalH = 0;
        (whByEmp[emp.id] || []).forEach(r => { fasTotalH += fasovkaDayAmount(r); });
        const total = hourPay + fasTotalH + adjTotal;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'hourly',
          base_rate: rate, worked_days: list.length, diff_days: 0,
          hours_total: hours, hour_pay: hourPay, fas_total: fasTotalH,
          adj_total: adjTotal, adjustments: adjList,
          total, advance: 0, remainder: total,
        };
      }
      // ГАРЯЧІ ПРОДАЖІ — окрема схема: два незалежні періоди
      // (керівні ролі сюди НЕ потрапляють — у РОПа своя мотивація нижче)
      if (emp.dept_code === 'hot' && !['rop','head','teamlead'].includes(emp.role)) {
        const isInsta = isDirectManagerName(emp.name);
        const monthEntries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        const ps = perByEmp[emp.id] || {};
        const r1 = periodRange(y, m, 1), r2 = periodRange(y, m, 2);
        const ent1 = monthEntries.filter(e => e.entry_date >= r1.from && e.entry_date <= r1.to);
        const ent2 = monthEntries.filter(e => e.entry_date >= r2.from && e.entry_date <= r2.to);
        const c1 = computeHotPeriod(ent1, ps[1], isInsta, `${y}-${String(m).padStart(2,'0')}`);
        const c2 = computeHotPeriod(ent2, ps[2], isInsta, `${y}-${String(m).padStart(2,'0')}`);
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const total = c1.total + c2.total + adjTotal;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'hot',
          is_insta: isInsta,
          period1: c1, period2: c2,
          worked_days: c1.shifts + c2.shifts,
          adj_total: adjTotal, adjustments: adjList,
          total,
          payout1: c1.total,          // виплата 15-го (за 1-14)
          payout2: c2.total + adjTotal, // виплата 1-го наст. (за 15-кінець)
          pay_schedule: 'hot',
          advance: c1.total, remainder: c2.total,
        };
      }
      // продажі / відмови: рахуємо із збереженого salary_calc
      // РЗПК з вересня 2026 — нові формули (роздріб/МО/ресейл), замість
      // старого percent_plan; місяці до вересня рахуються по-старому нижче.
      // Персональний виняток: якщо у співробітника задано власну дату
      // переходу (role_teamlead_since) — вона перекриває загальну (вересень).
      const empCutoverYm = emp.role_teamlead_since
        ? (emp.role_teamlead_since.toISOString ? emp.role_teamlead_since.toISOString() : String(emp.role_teamlead_since)).slice(0, 7)
        : RZPK_NEW_SCHEMES_CUTOVER_YM;
      const useNewForThisEmp = curYm >= empCutoverYm;
      // vin_op (Вінниця — Відділ продажу) рахується тими ж формулами, що й
      // РЗПК-Роздріб Дніпра — по аналогії, за проханням користувача
      if (useNewForThisEmp && (emp.dept_code === 'rzpk' || emp.dept_code === 'vin_op')) {
        // Тімліди: оклад рахується за днями, які ВИДНО в графіку (збережені + дефолтні
        // 10-19 для порожніх днів). Інакше людина без жодного збереженого робочого дня
        // отримувала 0 змін, хоча графік показує повний місяць.
        const { worked: workedGraphNew, train: trainGraphNew } = countWorkAndTrain(
          emp.role === 'teamlead'
            ? buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date)
            : (schedByEmp[emp.id] || []));
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        let calc = null;
        // Вінниця (vin_op): усі менеджери/тімліди — за схемою Роздрібу незалежно від поля team
        // (там є й «Нові співробітники», «Віддалено»); РОП/керівництво — окремо
        const retailTeam = (emp.dept_code === 'vin_op' && !['rop','head'].includes(emp.role)) ? 'Роздріб' : emp.team;
        if (retailTeam === 'Роздріб' && emp.role === 'teamlead') {
          calc = computeTeamleadRetailSalary(teamleadRetailByEmp[emp.id], workedGraphNew);
        } else if ((emp.team === 'Малий опт' || emp.team === 'Ресейл') && emp.role === 'teamlead') {
          calc = computeTeamleadMoSalary(teamleadMoByEmp[emp.id], workedGraphNew);
        } else if (emp.team === 'Малий опт' && !['rop','head','teamlead'].includes(emp.role)) {
          calc = computeMoManagerSalary(moManagerByEmp[emp.id], workedGraphNew);
        } else if (emp.team === 'Ресейл' && !['rop','head','teamlead'].includes(emp.role)) {
          calc = computeB2bManagerSalary(b2bManagerByEmp[emp.id], workedGraphNew);
        } else if (retailTeam === 'Роздріб' && !['rop','head','teamlead'].includes(emp.role)) {
          calc = computeRetailV2Salary(salByEmp[emp.id], workedGraphNew, {
            level: emp.level,
            curYm,
            isFirstMonth: isNewcomerWindow(effStart(emp), y, m, emp.dept_code),
            trainDays: trainGraphNew,
            prorateNewcomerPlan: emp.dept_code === 'vin_op',
          });
        }
        if (calc) {
          calc.total += adjTotal;
          calc.payout2 = Math.max(0, calc.payout2 + adjTotal);
          // тімліди: ставка — на 1-ше/15-те, допки окремою колонкою (крім Романенка/Даніелли — свій виняток)
          if (['teamlead_retail', 'teamlead_mo'].includes(calc.scheme_type) && !BONUS_ON_FIRST_IDS.includes(emp.id)) {
            splitLeaderPay(calc, calc.base_rate);
          }
          return {
            employee_id: emp.id, name: emp.name,
            dept_code: emp.dept_code, dept_name: emp.dept_name,
            role: emp.role, level: emp.level,
            adj_total: adjTotal, adjustments: adjList,
            ...calc,
          };
        }
        // немає team (напр. РОП відділу rzpk загалом) — падає у стару логіку нижче
      }
      if (SALES_DEPTS.includes(emp.dept_code) || ORDER_DEPTS.includes(emp.dept_code)) {
        // роль не має історії по місяцях (як і department_id раніше) — якщо
        // людину зробили тімлідом РЗПК заради нової формули (з вересня),
        // це НЕ повинно заднім числом ламати її серпневу (і раніше) ЗП, коли
        // вона фактично мала іншу роль. До дати переходу трактуємо роль
        // 'teamlead' у РЗПК як emp.prev_role (роль, яку людина реально мала
        // до переходу) — за замовчуванням 'manager' (як і було раніше),
        // але може бути й 'rop' тощо для конкретного співробітника
        // (напр. якщо вона була РОПом, а не звичайним менеджером).
        const effRole = (emp.dept_code === 'rzpk' && emp.role === 'teamlead' && !useNewForThisEmp)
          ? (emp.prev_role || 'manager') : emp.role;
        if (['rop','head','teamlead'].includes(effRole)) {
          // РОП відділів продажів — своя мотивація
          if (effRole === 'rop' && ROP_CFG[emp.dept_code]) {
            const rc = computeRopSalary(emp.dept_code, ropByEmp[emp.id], emp.custom_rop_rate,
              `${y}-${String(m).padStart(2, '0')}`);
            const adjList = adjByEmp[emp.id] || [];
            const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
            const total = rc.total + adjTotal;
            const payout1 = rc.rate / 2;   // аванс = половина ставки (враховує персональну ставку), допки й залишок ставки — у «15-те»
            const ropRow = {
              employee_id: emp.id, name: emp.name,
              dept_code: emp.dept_code, dept_name: emp.dept_name,
              role: effRole, level: emp.level,
              ...rc,
              adj_total: adjTotal, adjustments: adjList,
              total, payout1, payout2: Math.max(0, total - payout1),
              pay_schedule: 'sales',
              advance: payout1, remainder: Math.max(0, total - payout1),
            };
            // РОП: ставка — на 1-ше/15-те, допки (KPI, план, %, корегування) окремою колонкою
            // (крім Романенка/Даніелли — для них свій виняток нижче)
            if (!BONUS_ON_FIRST_IDS.includes(emp.id)) splitLeaderPay(ropRow, rc.rate);
            return ropRow;
          }
          return {
            employee_id: emp.id, name: emp.name,
            dept_code: emp.dept_code, dept_name: emp.dept_name,
            role: effRole, level: emp.level, scheme_type: 'sales',
            total: null, advance: null, remainder: null, note: 'керівна роль',
          };
        }
        const isOrder = ORDER_DEPTS.includes(emp.dept_code);
        // РЕАЛЬНІ відпрацьовані зміни/навчання — рахуємо ЛИШЕ по факту збережених
        // записів графіка (schedByEmp), а НЕ по buildMonthEntries: та функція
        // автозаповнює порожні/майбутні дні місяця дефолтним робочим статусом
        // (для розрахунку ставочників на кінець місяця), і якщо календар не
        // заповнили наперед кнопкою "Заповнити місяць" — незаповнені майбутні
        // дні хибно рахувались би як відпрацьовані.
        const { worked: workedGraph, train: trainDays } = countWorkAndTrain(schedByEmp[emp.id] || []);
        // Новачок: дата прийому в цьому місяці АБО (дата не задана + є навчання + не працював раніше)
        const isFirst = isFirstMonthByStartDate(effStart(emp), y, m)
          || (!emp.start_date && trainDays > 0 && !hadPrior.has(emp.id));
        const isSecondMonth = !isFirst && isSecondMonthByStartDate(effStart(emp), y, m);
        // computeSalesSalary тепер завжди повертає результат:
        //  • оборот=0 → лише аванс (виплата 1), total/payout2 = null (стадія авансу 31 числа)
        //  • оборот введено → повний розрахунок з розбивкою на 2 виплати
        const sc = computeSalesSalary(salByEmp[emp.id], isOrder,
          { workedFromGraph: workedGraph, trainDays, isFirstMonth: isFirst, isSecondMonth, level: emp.level, revenueFromDetail: revByEmp[emp.id] || 0 });
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: effRole, level: emp.level,
          scheme_type: isOrder ? 'orders_count' : 'percent_plan',
          ...sc,
        };
      }
     if (emp.scheme_type === 'mentor') {
        const monthEntries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        const fixScheme = { base_rate: emp.base_rate, norm_days: emp.norm_days, norm_type: emp.norm_type };
        const fixCalc = computeFixedRate(fixScheme, monthEntries, salByEmp[emp.id], y, m, [], emp.start_date);
        const mRow = mentorByEmp[emp.id] || {};
        const avgScore = parseFloat(mRow.avg_score) || 0;
        const groupIe = parseFloat(mRow.group_ie) || 0;
        const mentorV2 = `${y}-${String(m).padStart(2, '0')}` >= MENTOR_V2_CUTOVER_YM;
        const gradsCount = parseInt(mRow.grads_count) || 0;
        const qBonus = mentorQualityBonus(avgScore, mentorV2);
        const iBonus = mentorIeBonus(groupIe, mentorV2);
        const cBonus = mentorV2 ? mentorCountBonus(gradsCount) : 0;
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const total = fixCalc.total + qBonus + iBonus + cBonus + adjTotal;
        const payout1 = fixCalc.payout1;
        const payout2 = total - payout1;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'mentor',
          base_rate: emp.base_rate, worked_days: fixCalc.worked_days, diff_days: fixCalc.diff_days,
          fix_total: fixCalc.total,
          avg_score: avgScore, group_ie: groupIe,
          quality_bonus: qBonus, ie_bonus: iBonus,
          grads_count: gradsCount, count_bonus: cBonus,
          adj_total: adjTotal, adjustments: adjList,
          total, payout1, payout2,
          pay_schedule: 'staff',
          advance: payout1, remainder: payout2,
        };
      }
      if (emp.scheme_type === 'recruiter') {
        const monthEntries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        const fixScheme = { base_rate: emp.base_rate, norm_days: emp.norm_days, norm_type: emp.norm_type };
        const fixCalc = computeFixedRate(fixScheme, monthEntries, salByEmp[emp.id], y, m, [], emp.start_date, emp.id);
        const rRow = recruiterByEmp[emp.id] || {};
        const trainCandidates = parseInt(rRow.train_candidates) || 0;
        const salesCandidates = parseInt(rRow.sales_candidates) || 0;
        const adminBonus = parseFloat(rRow.admin_bonus) || 0;
        const trainBonus = trainCandidates * 200;
        const salesBonus = salesCandidates * 600;
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const total = fixCalc.total + trainBonus + salesBonus + adminBonus + adjTotal;
        const payout1 = fixCalc.payout1;
        const payout2 = total - payout1;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'recruiter',
          base_rate: emp.base_rate, worked_days: fixCalc.worked_days, diff_days: fixCalc.diff_days,
          fix_total: fixCalc.total,
          train_candidates: trainCandidates, sales_candidates: salesCandidates,
          train_bonus: trainBonus, sales_bonus: salesBonus, admin_bonus: adminBonus,
          adj_total: adjTotal, adjustments: adjList,
          total, payout1, payout2,
          pay_schedule: 'staff',
          advance: payout1, remainder: payout2,
        };
      }
      // вантажник з фіксом: 5000 завжди (незалежно від графіка) + години × ставка
      // (ПОДЕННО, з урахуванням rate_change_date всередині місяця — так само,
      // як для звичайної 'hourly'; fixed_amount на дні НЕ ділиться).
      // Годинна частина ЗАВЖДИ виплачується окремо через таблицю
      // "Склад по тижнях" (не тут) — в payout1/payout2 головної таблиці
      // йде ЛИШЕ фікс (+ ручні коригування), щоб не було подвійного обліку.
      if (emp.scheme_type === 'hourly_fixed') {
        const rate = parseFloat(emp.raw_base_rate) || 150;
        const fixedAmount = fixedAmountForMonth(y, m, emp.fixed_amount, emp.raw_prev_fixed_amount, emp.raw_fixed_amount_change_date);
        const list = hrByEmp[emp.id] || [];
        let hours = 0, hourPay = 0, hourPay1 = 0, hourPay2 = 0;
        list.forEach(r => {
          const h = parseFloat(r.hours) || 0;
          const dateStr = ymd(r.work_date);
          const dayRate = hourlyRateForDay(emp.raw_base_rate, emp.raw_prev_base_rate, emp.raw_rate_change_date, dateStr);
          const pay = h * dayRate;
          hours += h;
          hourPay += pay;
          const dd = parseInt(dateStr.slice(8, 10));
          if (dd <= 15) hourPay1 += pay; else hourPay2 += pay;
        });
        const adjList2 = adjByEmp[emp.id] || [];
        const adjTotal2 = adjList2.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        // total2 — інформаційна сума (фікс + години), для довідки в розбивці;
        // сама годинна частина ("hourPay") НЕ входить у payout1b/payout2b —
        // вона виплачується окремо, через "Склад по тижнях".
        let fasTotalHF = 0;
        (whByEmp[emp.id] || []).forEach(r => { fasTotalHF += fasovkaDayAmount(r); });
        const total2 = fixedAmount + hourPay + fasTotalHF + adjTotal2;
        const payout1b = fixedAmount / 2;
        const payout2b = fixedAmount - payout1b + adjTotal2;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'hourly_fixed',
          base_rate: rate, fixed_amount: fixedAmount,
          worked_days: list.length, diff_days: 0,
          hours_total: hours, hour_pay: hourPay, fas_total: fasTotalHF,
          adj_total: adjTotal2, adjustments: adjList2,
          total: total2, payout1: payout1b, payout2: payout2b,
          pay_schedule: 'staff',
          advance: payout1b, remainder: payout2b,
        };
      }
      // позмінна оплата (логісти на графіку 2/2 з 10.2026): ставка за ОДНУ
      // фактично відпрацьовану зміну (будь-який робочий статус з графіка),
      // без окладу/норми днів — скільки змін у графіку, стільки й множиться
      // на ставку. Дні відпочинку (2/2) люди ставлять собі самі вручну.
      // 2 виплати на місяць, як у решти персоналу (1-15 → 15-те, 16-кінець → 1-ше наст.).
      if (emp.scheme_type === 'shift_rate') {
        const rate = parseFloat(emp.base_rate) || 0;
        const entries = buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date);
        let shifts = 0, shifts1 = 0, shifts2 = 0;
        entries.forEach(e => {
          if (!isWorkStatus(e.status)) return;
          shifts += 1;
          const dd = parseInt(String(e.entry_date).slice(8, 10));
          if (dd <= 15) shifts1 += 1; else shifts2 += 1;
        });
        const adjList = adjByEmp[emp.id] || [];
        const adjTotal = adjList.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
        const shiftPay = shifts * rate;
        const total = shiftPay + adjTotal;
        const payout1 = shifts1 * rate;
        const payout2 = total - payout1;
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: 'shift_rate',
          base_rate: rate, worked_days: shifts, diff_days: 0,
          shift_pay: shiftPay,
          adj_total: adjTotal, adjustments: adjList,
          total, payout1, payout2,
          pay_schedule: 'staff',
          advance: payout1, remainder: payout2,
        };
      }
      const scheme = { base_rate: emp.base_rate, norm_days: emp.norm_days, norm_type: emp.norm_type };
      const hasScheme = emp.scheme_type === 'fixed_rate' && emp.base_rate > 0;
      if (!hasScheme) {
        return {
          employee_id: emp.id, name: emp.name,
          dept_code: emp.dept_code, dept_name: emp.dept_name,
          role: emp.role, level: emp.level,
          scheme_type: emp.scheme_type || null,
          total: null, advance: null, remainder: null,
          note: emp.scheme_type ? 'інша схема' : 'оклад не задано',
        };
      }
     const calc = computeFixedRate(scheme,
        buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date),
        salByEmp[emp.id], y, m, adjByEmp[emp.id], emp.start_date, emp.id);
      return {
        employee_id: emp.id, name: emp.name,
        dept_code: emp.dept_code, dept_name: emp.dept_name,
        role: emp.role, level: emp.level,
        start_date: emp.start_date,
        ...calc,
      };
    });

    // ВИНЯТОК: Романенко Антон (102) і Даніелла (108) — на 15-те лише половина
    // ставки, а ВСЕ інше (друга половина ставки, допки, %, бонуси) — на 1-ше.
    // Стандартна 'sales'-схема навпаки (1-ше аванс = півставки, 15-те = залишок+%),
    // тому для них міняємо виплати місцями.
    rows.forEach(r => {
      if (!BONUS_ON_FIRST_IDS.includes(r.employee_id)) return;
      if (r.pay_schedule !== 'sales' || r.total == null || r.payout1 == null) return;
      const half = Math.min(r.payout1, r.total);
      r.payout2 = half;                                   // 15-те = півставки
      r.payout1 = Math.max(0, r.total - half);            // 1-ше = решта разом з допками
      r.advance = r.payout1; r.remainder = r.payout2;
    });

    // ВИНЯТОК (14.12.2026): Лунько Євгенія і Пальчун Елла — додаткові дні понад норму
    // (+2 / +1 день, переробка за ціною дня) виплачуються разом з 15-м (аванс), а не 1-го.
    const OT_ON_15_NAMES = ['Лунько Євгенія', 'Пальчун Елла'];
    rows.forEach(r => {
      if (!OT_ON_15_NAMES.includes(String(r.name || '').trim())) return;
      if (r.pay_schedule !== 'staff' || r.total == null || r.payout1 == null || r.payout2 == null) return;
      const ot = Math.max(0, parseFloat(r.day_adjust) || 0);
      if (!(ot > 0)) return;
      const shift = Math.min(ot, Math.max(0, r.payout2));
      r.payout1 = r2((parseFloat(r.payout1) || 0) + shift);
      r.payout2 = r2((parseFloat(r.payout2) || 0) - shift);
      r.advance = r.payout1; r.remainder = r.payout2;
    });

    // ВИНЯТОК (14.12.2026): Овсюченко Луїза — премія/корегування (+) виплачується
    // разом з 15-м (аванс), а не 1-го.
    const ADJ_ON_15_NAMES = ['Овсюченко Луїза'];
    rows.forEach(r => {
      if (!ADJ_ON_15_NAMES.includes(String(r.name || '').trim())) return;
      if (r.pay_schedule !== 'staff' || r.total == null || r.payout1 == null || r.payout2 == null) return;
      const adj = Math.max(0, parseFloat(r.adj_total) || 0);
      if (!(adj > 0)) return;
      const shift = Math.min(adj, Math.max(0, r.payout2));
      r.payout1 = r2((parseFloat(r.payout1) || 0) + shift);
      r.payout2 = r2((parseFloat(r.payout2) || 0) - shift);
      r.advance = r.payout1; r.remainder = r.payout2;
    });

    // НІЧНІ зміни складу: окремо від денних, додаються до підсумку співробітника
    // (будь-яка схема). Період 1 = дні 1-15, період 2 = 16-кінець.
    try {
      const nRows = await q(`SELECT * FROM warehouse_night WHERE work_date BETWEEN $1 AND $2`, [start, end]);
      const nBy = {};
      nRows.forEach(nr => { (nBy[nr.employee_id] = nBy[nr.employee_id] || []).push(nr); });
      rows.forEach(r => {
        const list = nBy[r.employee_id];
        if (!list || !list.length) return;
        let p1 = 0, p2 = 0, over = 0, exit = 0, piece = 0, hourPay = 0, plans = 0, planFail = 0;
        list.forEach(nr => {
          const a = nightDayAmount(nr);
          if (parseInt(ymd(nr.work_date).slice(8, 10)) <= 15) p1 += a.total; else p2 += a.total;
          over += a.over; exit += a.exit; piece += a.pack + a.fasovka; hourPay += a.hourPay;
          if (a.plan_ok === true) plans++; else if (a.plan_ok === false) planFail++;
        });
        const nt = r2(p1 + p2);
        r.night_days = list.length; r.night_total = nt; r.night_p1 = r2(p1); r.night_p2 = r2(p2);
        r.night_over = r2(over); r.night_exit = r2(exit); r.night_piece = r2(piece); r.night_hour_pay = r2(hourPay);
        r.night_plan_ok = plans; r.night_plan_fail = planFail;
        r.total = (parseFloat(r.total) || 0) + nt;
        // Ночі з warehouse_night ВИПЛАЧУЮТЬСЯ через "Склад по тижнях" (туди потрапляє
        // кожен, у кого є такі записи, незалежно від схеми). Тому в payout1/payout2/
        // remainder головної таблиці їх НЕ додаємо — інакше подвійна виплата
        // (напр. Васильковський: 10 200 ₴ і в авансі/залишку, і в тижневій таблиці).
        // У total ніч лишається — це інформаційна сума за місяць.
      });
    } catch (e) { console.error('night finance:', e.message); }

    // авансові виплати заздалегідь — аванс, виданий ДО 15-го, зменшує ту
    // виплату, що покриває період до 15-го; аванс, виданий 15-го і пізніше —
    // зменшує виплату, що покриває період 15–1-ше. Для звичайних схем
    // (pay_schedule='staff'/'hot'/...) це payout1 (15-те)/payout2 (1-ше)
    // відповідно; для 'sales' (продажі/відмови/РОП/холодка) — навпаки,
    // бо там payout2 виплачується 15-го, а payout1 — 1-го наступного.
    const advRows = await q(
      `SELECT employee_id, payment_date, amount FROM advance_payments
       WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    const advBefore15 = {}, advFrom15 = {};
    advRows.forEach(a => {
      const amt = parseFloat(a.amount) || 0;
      const day = a.payment_date ? new Date(a.payment_date).getUTCDate() : 1; // без дати — вважаємо "до 15-го"
      const bucket = day < 15 ? advBefore15 : advFrom15;
      bucket[a.employee_id] = (bucket[a.employee_id] || 0) + amt;
    });

    rows.forEach(r => {
      const advToP1 = r.pay_schedule === 'sales' ? (advFrom15[r.employee_id] || 0) : (advBefore15[r.employee_id] || 0);
      const advToP2 = r.pay_schedule === 'sales' ? (advBefore15[r.employee_id] || 0) : (advFrom15[r.employee_id] || 0);
      r.advance_taken = advToP1 + advToP2; // для сумісності — загальна сума за місяць
      r.advance_p1 = advToP1;
      r.advance_p2 = advToP2;
      if ((advToP1 > 0 || advToP2 > 0) && r.payout1 != null) {
        r.payout1_before_advance = r.payout1;
        const leftover1 = Math.max(0, advToP1 - r.payout1);
        r.payout1 = Math.max(0, r.payout1 - advToP1);
        if (r.payout2 != null) {
          r.payout2_before_advance = r.payout2;
          const afterOwn = Math.max(0, r.payout2 - advToP2);
          r.payout2 = Math.max(0, afterOwn - leftover1);
        }
      }
    });

    // деталізація по компонентах (ставка, кожен бонус, корегування) — не чіпає total/payout1/payout2
    rows.forEach(r => {
      const b = buildBreakdown(r);
      r.breakdown = b.all;                 // суцільний список (для UI)
      r.breakdown_components = b.components; // без корегувань (для експорту в колонки)
      if (r.night_total) {
        const it = { label: `Ніч (${r.night_days} зм.)`, amount: r.night_total };
        r.breakdown.push(it); r.breakdown_components.push(it);
      }
    });

    return rows;
}

// ═══════════════════════════════════════════════════════════
// ХОЛОДКА — менеджери гарячого відділу вносять замовлення на "холодну" базу
// (відділ rzpk), окремо від своєї гарячої ЗП. Комісія: % від суми холодки,
// ОДНА сума за весь місяць (без розбивки на періоди). Мажара — 5%,
// решта менеджерів гарячого відділу — 0.2% (дефолт, редагується вручну).
// Показується ЯК ОКРЕМИЙ рядок у фінансах відділу rzpk (пр. "Ім'я (холодка)"),
// щоб не змішувати з гарячою ЗП і з ЗП штатних rzpk-менеджерів.
// ═══════════════════════════════════════════════════════════
async function computeHotColdRows(y, m) {
  // effDeptCode — так само, як у computeFinanceRows: якщо місяць, що рахуємо,
  // передує dept_transfer_date співробітника, його відділ на той момент був
  // prev_department_id, а НЕ поточний department_id. Без цього людина, що
  // перейшла в "гарячу" з 1-го числа іншого місяця, помилково потрапляла б
  // у список "холодки" й за ті місяці, коли вона ще була в РЗПК.
  const end = new Date(y, m, 0).toISOString().slice(0, 10);
  const effDeptCode = `(CASE WHEN e.dept_transfer_date IS NOT NULL AND $1 < e.dept_transfer_date THEN pd.code ELSE d.code END)`;
  const hotMgrs = await q(
    `SELECT e.id, e.name FROM employees e
     JOIN departments d ON d.id = e.department_id
     LEFT JOIN departments pd ON pd.id = e.prev_department_id
     WHERE ${effDeptCode} = 'hot' AND e.is_active = true
       AND e.role NOT IN ('rop','head','teamlead')
     ORDER BY e.name`,
    [end]
  );
  if (!hotMgrs.length) return [];

  let incomeRows = [];
  try {
    incomeRows = await q(
      `SELECT * FROM hot_cold_income WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
  } catch (e) { incomeRows = []; }
  const byEmp = {};
  incomeRows.forEach(r => { byEmp[r.employee_id] = r; });

  const rzpkDept = await q(`SELECT name FROM departments WHERE code='rzpk' LIMIT 1`);
  const deptName = rzpkDept[0]?.name || 'РЗПК';

  return hotMgrs.map(emp => {
    const inc = byEmp[emp.id];
    const coldSum = inc ? parseFloat(inc.cold_sum) || 0 : 0;
    const pct = inc ? parseFloat(inc.pct) || 0 : 0.2;
    const amount = Math.round(coldSum * pct) / 100;
    const override1 = inc && inc.override1 != null ? parseFloat(inc.override1) : null;
    const override2 = inc && inc.override2 != null ? parseFloat(inc.override2) : null;
    return {
      employee_id: emp.id,
      name: `${emp.name} (холодка)`,
      dept_code: 'rzpk',
      dept_name: deptName,
      scheme_type: 'hot_cold',
      pay_schedule: 'sales',
      cold_sum: coldSum,
      cold_pct: pct,
      payout1: null,
      payout2: inc ? amount : null,
      total: inc ? amount : null,
      note: inc ? null : 'холодка не внесена',
      // окремий статус виплати холодки — НЕ спільний з основною ЗП (payout_status),
      // щоб override гарячої ЗП більше не "протікав" у рядок холодки того самого employee_id
      paid1: !!(inc && inc.paid1), paid2: !!(inc && inc.paid2),
      reviewed1: !!(inc && inc.reviewed1), reviewed2: !!(inc && inc.reviewed2),
      override1, override2,
      pay1: override1, pay2: override2 != null ? override2 : (inc ? amount : null),
      is_cold_row: true,
    };
  });
}

// ═══════════════════════════════════════════════════════════
// ДОПЛАТИ ВІД КОМЕРЦІЙНОГО ДИРЕКТОРА — Луїзі/Олександру (адмінка/навчання)
// за допомогу відділу продажів. Сума йде у фонд alloc_dept_code (напр. rzpk),
// а не у фонд їхнього фактичного відділу — окремим рядком "Ім'я (допомога)".
// ═══════════════════════════════════════════════════════════
async function computeAllocatedAdjRows(y, m, dept) {
  let adjRows = [];
  try {
    adjRows = await q(
      `SELECT sa.*, e.name AS emp_name
       FROM salary_adjustments sa
       JOIN employees e ON e.id = sa.employee_id
       WHERE sa.calc_year=$1 AND sa.calc_month=$2 AND sa.alloc_dept_code IS NOT NULL`,
      [y, m]
    );
  } catch (e) { adjRows = []; }
  if (dept) adjRows = adjRows.filter(a => a.alloc_dept_code === dept);

  const byKey = {};
  adjRows.forEach(a => {
    const key = `${a.employee_id}_${a.alloc_dept_code}`;
    byKey[key] = byKey[key] || { employee_id: a.employee_id, emp_name: a.emp_name, alloc_dept_code: a.alloc_dept_code, total: 0, items: [] };
    byKey[key].total += parseFloat(a.amount) || 0;
    byKey[key].items.push({ label: a.comment || a.type || 'Доплата', amount: parseFloat(a.amount) || 0 });
  });

  const deptListRows = await q(`SELECT code, name FROM departments`);
  const deptNameByCode = {}; deptListRows.forEach(d => { deptNameByCode[d.code] = d.name; });

  return Object.values(byKey).map(v => ({
    employee_id: v.employee_id,
    name: `${v.emp_name} (допомога)`,
    dept_code: v.alloc_dept_code,
    dept_name: deptNameByCode[v.alloc_dept_code] || v.alloc_dept_code,
    scheme_type: 'alloc_adj',
    pay_schedule: 'staff',
    payout1: 0,
    payout2: v.total,
    total: v.total,
    breakdown: v.items,
  }));
}

app.get('/api/hot-cold-income', async (req, res) => {
  try {
    const { employee_id, year, month } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    let sql = `SELECT * FROM hot_cold_income WHERE calc_year=$1 AND calc_month=$2`;
    const params = [y, m];
    if (employee_id) { sql += ` AND employee_id=$3`; params.push(parseInt(employee_id)); }
    res.json(await q(sql, params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/hot-cold-income', requireAuth, async (req, res) => {
  try {
    if (!req.user.can_salary) return res.status(403).json({ error: 'Немає доступу до ЗП' });
    const { employee_id, calc_year, calc_month, cold_sum, pct } = req.body;
    const rows = await q(
      `INSERT INTO hot_cold_income (employee_id, calc_year, calc_month, cold_sum, pct, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month)
       DO UPDATE SET cold_sum=$4, pct=$5, updated_at=NOW()
       RETURNING *`,
      [employee_id, calc_year, calc_month, cold_sum || 0, pct != null ? pct : 0.2]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// СТАТУС ВИПЛАТИ "ХОЛОДКИ" — окремо від payout_status основної ЗП, щоб
// override гарячої ЗП не змішувався з холодкою того самого employee_id.
// ═══════════════════════════════════════════════════════════
app.put('/api/hot-cold-payout-status', requireFinance, async (req, res) => {
  try {
    const { employee_id, calc_year, calc_month, payout_no, paid, amount_override, reviewed } = req.body;
    const overrideProvided = Object.prototype.hasOwnProperty.call(req.body, 'amount_override');
    const paidProvided = Object.prototype.hasOwnProperty.call(req.body, 'paid');
    const reviewedProvided = Object.prototype.hasOwnProperty.call(req.body, 'reviewed');
    const overrideVal = (amount_override === '' || amount_override == null) ? null : amount_override;

    // забезпечити наявність базового рядка (cold_sum=0 за замовчуванням)
    await q(
      `INSERT INTO hot_cold_income (employee_id, calc_year, calc_month, cold_sum, pct, updated_at)
       VALUES ($1,$2,$3,0,0.2,NOW())
       ON CONFLICT (employee_id, calc_year, calc_month) DO NOTHING`,
      [employee_id, calc_year, calc_month]
    );

    const paidCol = payout_no === 1 ? 'paid1' : 'paid2';
    const overrideCol = payout_no === 1 ? 'override1' : 'override2';
    const paidAtCol = payout_no === 1 ? 'paid1_at' : 'paid2_at';
    const reviewedCol = payout_no === 1 ? 'reviewed1' : 'reviewed2';

    const sets = [];
    const params = [];
    if (paidProvided) {
      params.push(paid === true); sets.push(`${paidCol}=$${params.length}`);
      params.push(paid === true ? new Date() : null); sets.push(`${paidAtCol}=$${params.length}`);
    }
    if (overrideProvided) { params.push(overrideVal); sets.push(`${overrideCol}=$${params.length}`); }
    if (reviewedProvided) { params.push(reviewed === true); sets.push(`${reviewedCol}=$${params.length}`); }
    if (!sets.length) return res.json({ ok: true });
    params.push(employee_id, calc_year, calc_month);
    const rows = await q(
      `UPDATE hot_cold_income SET ${sets.join(', ')}, updated_at=NOW()
       WHERE employee_id=$${params.length-2} AND calc_year=$${params.length-1} AND calc_month=$${params.length}
       RETURNING *`,
      params
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/finance', requireFinance, async (req, res) => {
  try {
    const { year, month, dept } = req.query;
    const y = parseInt(year || new Date().getFullYear());
    const m = parseInt(month || new Date().getMonth() + 1);
    const restrictedSet = await getRestrictedDeptCodes();
    // якщо в юзера обмежений список відділів — не даємо запросити чужий dept напряму
    if (req.user.depts && dept && !req.user.depts.includes(dept)) {
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    }
    // ізоляція філії Вінниця — не даємо запросити vin_* dept без доступу,
    // і навпаки не даємо vinnitsaOnly-акаунту запросити відділ Дніпра
    if (dept && !canDept(req.user, dept, restrictedSet) && !(req.user.only_employee_id)) {
      return res.status(403).json({ error: 'Немає доступу до цього відділу' });
    }
    let rows = await computeFinanceRows(y, m, dept);
    // "холодка" — гарячі менеджери вносять замовлення на rzpk, рахуємо окремо
    if (!dept || dept === 'rzpk') {
      const coldRows = await computeHotColdRows(y, m);
      coldRows.forEach(r => {
        const b = buildBreakdown(r);
        r.breakdown = b.all;
        r.breakdown_components = b.components;
      });
      rows = rows.concat(coldRows);
      // допомога РЗПК від комерційного директора (Луїза/Олександр) — окремі рядки
      const allocRows = await computeAllocatedAdjRows(y, m, 'rzpk');
      rows = rows.concat(allocRows);
    }
    // без обмеження в user.depts — фінанси повні; з обмеженням — тільки дозволені відділи
    if (req.user.depts) {
      rows = rows.filter(r => req.user.depts.includes(r.dept_code));
    }
    // ізоляція філії Вінниця у зведеному (без dept) запиті: приховуємо
    // vin_* рядки від усіх, крім явно дозволених; vinnitsaOnly-акаунтам —
    // навпаки, приховуємо все, крім vin_*.
    rows = rows.filter(r => canDept({ ...req.user, can_salary: true }, r.dept_code, restrictedSet));
    // тим, кому дозволено бачити ЗП лише ОДНОГО конкретного співробітника
    // (напр. керівник з доступом до мотивації лише свого підлеглого) —
    // не показуємо весь відділ, тільки цей рядок.
    if (req.user.only_employee_id) {
      rows = rows.filter(r => r.employee_id === req.user.only_employee_id);
    }
    // статуси виплат (галочка бухгалтера + ручні суми)
    let payStat = [];
    try {
      payStat = await q(`SELECT * FROM payout_status WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    } catch (e) { payStat = []; }   // таблиці ще нема — не падаємо
    const payByEmp = {};
    payStat.forEach(p => {
      (payByEmp[p.employee_id] = payByEmp[p.employee_id] || {})[p.payout_no] = p;
    });

    // статус «видано в конверті» для корегувань
    let corrStat = [];
    try {
      corrStat = await q(`SELECT * FROM correction_payout_status WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    } catch (e) { corrStat = []; }
    const corrByEmp = {};
    corrStat.forEach(c => { corrByEmp[c.employee_id] = c; });
    // статуси перевірки керівником (жовта галочка)
    let reviewStat = [];
    try {
      reviewStat = await q(`SELECT * FROM payout_review_status WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
    } catch (e) { reviewStat = []; }
    const reviewByEmp = {};
    reviewStat.forEach(p => {
      (reviewByEmp[p.employee_id] = reviewByEmp[p.employee_id] || {})[p.payout_no] = p;
    });
    // приклеїти статуси виплат + ручні суми (override має пріоритет)
    rows.forEach(r => {
      // рядки "холодки" вже мають власний, окремий статус виплат
      // (paid1/paid2/override1/override2), приклеєний у computeHotColdRows —
      // НЕ чіпаємо їх тут, інакше override основної ЗП employee_id "протече"
      // в рядок холодки того самого співробітника (був такий баг раніше)
      if (r.is_cold_row) {
        r.corr_paid = !!(corrByEmp[r.employee_id] && corrByEmp[r.employee_id].paid);
        return;
      }
      const ps = payByEmp[r.employee_id] || {};
      const p1 = ps[1], p2 = ps[2];
      r.paid1 = !!(p1 && p1.paid);
      r.paid2 = !!(p2 && p2.paid);
      r.paid1_at = p1?.paid_at || null;
      r.paid2_at = p2?.paid_at || null;
      r.override1 = p1 && p1.amount_override != null ? parseFloat(p1.amount_override) : null;
      r.override2 = p2 && p2.amount_override != null ? parseFloat(p2.amount_override) : null;
      // фактична сума до виплати: ручна, якщо задана
      r.pay1 = r.override1 != null ? r.override1 : r.payout1;
      r.pay2 = r.override2 != null ? r.override2 : r.payout2;
      // якщо перша виплата вже має ручну суму (заплатили більше/менше дефолтного
      // авансу), а другу ще НЕ переозначили вручну — перерахувати залишок від
      // фактично виданої суми, а не від дефолтного авансу (інакше 15-те/1-ше
      // наступного числа буде завищене чи занижене на різницю). Також віднімаємо
      // авансові виплати заздалегідь (advance_payments) — вони реальні окремі
      // видачі грошей ПОВЕРХ самої суми "15-те", а не вже "закладені" в override1.
      // Не чіпаємо 'hot' — там два періоди незалежні, а не аванс+залишок.
      if (BONUS_ON_FIRST_IDS.includes(r.employee_id) && r.pay_schedule === 'sales') {
        // зворотний порядок: 15-те фіксоване (півставки), 1-ше = решта від фактично виданого 15-го
        if (r.override2 != null && r.override1 == null && r.total != null) {
          r.payout1 = Math.max(0, r.total - r.override2 - (r.advance_p1||0) - (r.advance_p2||0));
          r.pay1 = r.payout1;
        }
      } else if (r.override1 != null && r.override2 == null && r.total != null && r.pay_schedule !== 'hot') {
        // для лінійних керівників допки окремо — залишок рахуємо лише від ставки
        const tgtTotal = (r.bonus_extra != null) ? Math.min(r.leader_base, r.total) : r.total;
        r.payout2 = Math.max(0, tgtTotal - r.override1 - (r.advance_p1||0) - (r.advance_p2||0));
        r.pay2 = r.payout2;
      }
      // чи видано корегування окремо в конверті
      r.corr_paid = !!(corrByEmp[r.employee_id] && corrByEmp[r.employee_id].paid);
      // чи перевірено керівником (жовта галочка) — окремо на 15-те/1-ше
      const rv = reviewByEmp[r.employee_id] || {};
      r.reviewed1 = !!(rv[1] && rv[1].reviewed);
      r.reviewed2 = !!(rv[2] && rv[2].reviewed);
    });
    // Не показуємо у Фінансах тих, у кого за місяць 0 змін і немає жодних грошей/відміток
    // (раніше залишалися в списку «нулями», хоча людина давно не працює).
    rows = rows.filter(r => {
      if (r.is_cold_row) return true;
      const noWork = !(parseFloat(r.worked_days) > 0) && !(parseFloat(r.train_days) > 0);
      const noMoney = !(parseFloat(r.total) || 0) && !(parseFloat(r.payout1) || 0) && !(parseFloat(r.payout2) || 0)
        && !(parseFloat(r.pay1) || 0) && !(parseFloat(r.pay2) || 0) && !(parseFloat(r.adj_total) || 0)
        && !(parseFloat(r.advance_p1) || 0) && !(parseFloat(r.advance_p2) || 0);
      const noMarks = !r.paid1 && !r.paid2 && r.override1 == null && r.override2 == null;
      return !(noWork && noMoney && noMarks);
    });
    // агрегати по відділах (лише ті, у кого порахувалось) + скільки ще «на авансі»
    // (виплата 1 вже є, а total ще null — оборот не внесено)
    // РОП/тімлід/керівник (NO_PLAN_ROLES) — рахуємо ОКРЕМОЮ групою "Лінійні
    // керівники", а не всередині середньої по відділу продажів (інакше їхня
    // зовсім інша за розміром ЗП спотворює середню по звичайних менеджерах).
    // r.dept_code саме поле НЕ чіпаємо — воно й далі потрібне для контролю
    // доступу (req.user.depts) та посилання "› у відділ" при кліку.
    const isSalesLikeDept = code => SALES_DEPTS.includes(code) || ORDER_DEPTS.includes(code);
    const groupKey = r => (isSalesLikeDept(r.dept_code) && ['rop','teamlead'].includes(r.role)) ? '__leaders__' : r.dept_code;
    const groupName = r => (isSalesLikeDept(r.dept_code) && ['rop','teamlead'].includes(r.role)) ? 'Лінійні керівники' : r.dept_name;

    const deptPeople = {};
    rows.forEach(r => {
      if (r.payout1 == null && r.total == null) return; // немає жодних даних (керівна роль тощо)
      const gk = groupKey(r);
      const p = deptPeople[gk] = deptPeople[gk] || { dept_code: gk, dept_name: groupName(r), total_people: 0, pending: 0 };
      p.total_people += 1;
      if (r.total == null) p.pending += 1;
    });

    const deptAgg = {};
    rows.forEach(r => {
      if (r.total == null) return;
      const gk = groupKey(r);
      const a = deptAgg[gk] = deptAgg[gk] || {
        dept_code: gk, dept_name: groupName(r),
        count: 0, sum: 0, min: Infinity, max: -Infinity,
      };
      a.count += 1; a.sum += r.total;
      a.min = Math.min(a.min, r.total);
      a.max = Math.max(a.max, r.total);
    });
    const depts = Object.values(deptAgg).map(a => ({
      ...a,
      avg: a.count ? a.sum / a.count : 0,
      min: a.min === Infinity ? 0 : a.min,
      max: a.max === -Infinity ? 0 : a.max,
      pending: deptPeople[a.dept_code]?.pending || 0,
    }));
    // відділи, де ЖОДЕН total ще не порахований — інакше вони зникають зі зведення повністю
    Object.values(deptPeople).forEach(p => {
      if (!deptAgg[p.dept_code]) {
        depts.push({
          dept_code: p.dept_code, dept_name: p.dept_name,
          count: 0, sum: 0, avg: 0, min: 0, max: 0,
          pending: p.pending, all_pending: true,
        });
      }
    });

    res.json({ year: y, month: m, rows, depts });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// з жовтня 2026 "Склад по тижнях" рахує 2 періоди на місяць (1-15/16-кінець)
// замість щотижневих пн-нд блоків; до цієї дати — стара щотижнева логіка
// (вересень і раніше лишаються без змін заднім числом).
const WAREHOUSE_WEEKS_BIWEEKLY_CUTOVER_YM = '2026-10';

// GET /api/finance/warehouse-weeks?year=&month=
// З жовтня 2026: розбивка на 2 періоди на місяць (1-15 та 16-кінець) — як у
// головній таблиці Фінансів. Дата виплати: 1-15 → 15-те цього місяця,
// 16-кінець → 1-ше наступного місяця.
// До жовтня 2026: стара щотижнева розбивка (пн-нд), виплата — наступний
// понеділок після кінця тижня.
app.get('/api/finance/warehouse-weeks', requireFinance, async (req, res) => {
  try {
    const y = parseInt(req.query.year || new Date().getFullYear());
    const m = parseInt(req.query.month || new Date().getMonth() + 1);
    const daysInMonth = new Date(y, m, 0).getDate();
    const curYm = `${y}-${String(m).padStart(2,'0')}`;
    const useBiweekly = curYm >= WAREHOUSE_WEEKS_BIWEEKLY_CUTOVER_YM;

    let weeks;
    if (useBiweekly) {
      // нарізка на 2 періоди на місяць: 1-15 та 16-кінець
      weeks = [{ startDay: 1, endDay: Math.min(15, daysInMonth) }];
      if (daysInMonth > 15) weeks.push({ startDay: 16, endDay: daysInMonth });
    } else {
      // стара нарізка на тижні пн-нд у межах місяця
      weeks = [];
      let d = 1;
      while (d <= daysInMonth) {
        const startDay = d;
        let endDay = d;
        while (endDay < daysInMonth) {
          const dow = new Date(y, m - 1, endDay).getDay();
          if (dow === 0) break;         // неділя — кінець тижня
          endDay++;
        }
        weeks.push({ startDay, endDay });
        d = endDay + 1;
      }
    }

    // склад-співробітники (piece_warehouse + hourly + hourly_fixed + warehouse_hybrid)
    // разом з raw prev_base_rate/rate_change_date — потрібно для поденного
    // розрахунку ставки вантажників (hourly/hourly_fixed), якщо ставка
    // змінюється всередині місяця (аналогічно computeFinanceRows).
    const start = `${y}-${String(m).padStart(2,'0')}-01`;
    const end   = `${y}-${String(m).padStart(2,'0')}-${String(daysInMonth).padStart(2,'0')}`;

    // окрім тих, у кого схема ЗАРАЗ склад-відрядна/гібрид/погодинна, беремо
    // ще й тих, у кого схема ПОМІНЯЛАСЬ на щось інше (напр. на оклад) САМЕ
    // ВСЕРЕДИНІ цього місяця — інакше дні ДО дати переходу (коли людина ще
    // фактично пакувала/фасувала) зникають з тижневого звіту заднім числом.
    // Довбня Наталья (id=160) вже давно переведена на fixed_rate НАПРЯМУ в
    // БД (scheme_type='fixed_rate', prev_scheme_type/scheme_type_change_date
    // так і лишились NULL — той самий механізм, що для Шквіри, тут просто не
    // застосований), тому дата-орієнтована CASE нижче її не бачить. Але вона
    // й далі фактично здає фасовку (є записи у warehouse_daily) — тому
    // ловимо її явним винятком, а не переробляємо її схему в БД (щоб не
    // зачепити вже порахований/позначений виплаченим підсумок у "Фінансах").
    const WAREHOUSE_HYBRID_FALLBACK_IDS = [160];
    const emps = await q(
      `SELECT e.id, e.name, d.code AS dept_code, s.scheme_type, s.base_rate, s.prev_base_rate, s.rate_change_date,
              s.prev_scheme_type, s.scheme_type_change_date
       FROM employees e
       JOIN departments d ON d.id = e.department_id
       JOIN salary_schemes s ON s.employee_id = e.id
       WHERE (e.is_active = true
               -- звільнений, але в цьому місяці має реальні записи складу —
               -- лишається у звіті, інакше його сума є в "Складі", але зникає
               -- зі "Складу по тижнях". Беремо лише warehouse_daily/hourly_daily
               -- (саме з них рахується сума), без графіка — щоб дубль-запис
               -- звільненого без даних не давав порожню колонку.
               OR EXISTS (SELECT 1 FROM warehouse_daily wd WHERE wd.employee_id = e.id AND wd.work_date BETWEEN $1 AND $2)
               OR EXISTS (SELECT 1 FROM hourly_daily hd WHERE hd.employee_id = e.id AND hd.work_date BETWEEN $1 AND $2))
         AND (
           -- ефективна схема на ВЕСЬ місяць (як у computeFinanceRows): якщо
           -- дата переходу ще не настала до кінця місяця — рахуємо стару
           -- схему (охоплює й випадок "перехід стоїть з наступного місяця",
           -- коли він коректно записаний через scheme_type_change_date).
           (CASE WHEN s.scheme_type_change_date IS NOT NULL AND $2 < s.scheme_type_change_date
                 THEN s.prev_scheme_type ELSE s.scheme_type END)
             IN ('piece_warehouse','hourly','hourly_fixed','warehouse_hybrid')
           -- + перехід САМЕ ВСЕРЕДИНІ цього місяця (напр. Шквіра: 15.09) —
           -- дні до дати переходу все одно рахувались за старою схемою.
           OR (s.scheme_type_change_date BETWEEN $1 AND $2
               AND s.prev_scheme_type IN ('piece_warehouse','hourly','hourly_fixed','warehouse_hybrid'))
           -- + явний виняток (див. коментар вище)
           OR e.id = ANY($3)
           -- + хто має НІЧНІ зміни цього місяця (будь-яка схема)
           OR e.id IN (SELECT employee_id FROM warehouse_night WHERE work_date BETWEEN $1 AND $2)
         )
       ORDER BY e.name`, [start, end, WAREHOUSE_HYBRID_FALLBACK_IDS]);
    // ізоляція філій: Дніпро не бачить складу Вінниці (vin_*) і навпаки —
    // та сама перевірка canDept, що й у головній таблиці Фінансів
    const _restrictedSet = await getRestrictedDeptCodes();
    for (let _i = emps.length - 1; _i >= 0; _i--) {
      if (!canDept({ ...req.user, can_salary: true }, emps[_i].dept_code, _restrictedSet)) emps.splice(_i, 1);
    }
    // власник/адмін бачить обидві філії — тому фронтенд передає, яку саме
    // показувати (?branch=vin | main): у Вінниці лише vin_*, у Дніпрі без vin_*
    const _branch = req.query.branch;
    if (_branch === 'vin' || _branch === 'main') {
      for (let _i = emps.length - 1; _i >= 0; _i--) {
        const isVin = String(emps[_i].dept_code || '').startsWith('vin_');
        if ((_branch === 'vin') !== isVin) emps.splice(_i, 1);
      }
    }
    // мапа схем для правильного підрахунку (гібрид рахує ТІЛЬКИ фасовку у тижнях)
    // — для тих, у кого дата переходу ще не настала (весь місяць) або настала
    // ВСЕРЕДИНІ місяця, використовуємо ПОПЕРЕДНЮ схему (саме за нею рахувались
    // дні до дати переходу).
    const schemeById = {};
    emps.forEach(e => {
      if (WAREHOUSE_HYBRID_FALLBACK_IDS.includes(e.id)) { schemeById[e.id] = 'warehouse_hybrid'; return; }
      const cd = ymd(e.scheme_type_change_date);
      const wholeMonthBeforeChange = cd && end < cd;
      const midMonthChange = cd && cd >= start && cd <= end
        && ['piece_warehouse','hourly','hourly_fixed','warehouse_hybrid'].includes(e.scheme_type) === false;
      const usesPrev = wholeMonthBeforeChange || midMonthChange;
      schemeById[e.id] = usesPrev ? e.prev_scheme_type : e.scheme_type;
    });
    const wh = await q(`SELECT * FROM warehouse_daily WHERE work_date BETWEEN $1 AND $2`, [start, end]);
    const hr = await q(`SELECT * FROM hourly_daily WHERE work_date BETWEEN $1 AND $2`, [start, end]);
    const nightRows = await q(`SELECT * FROM warehouse_night WHERE work_date BETWEEN $1 AND $2`, [start, end]);

    // компоненти суми по співробітнику по днях (щоб і сума, і деталізація
    // рахувались з тих самих чисел — сума в тижні не зміниться)
    const dayComp = {}; // "empId_day" -> {pack,fasovka,exit,hourPay,hours}
    const addComp = (key, patch) => {
      const c = dayComp[key] = dayComp[key] || { pack: 0, fasovka: 0, exit: 0, hourPay: 0, hours: 0, night: 0, nightOver: 0 };
      Object.keys(patch).forEach(k => { c[k] += patch[k]; });
    };
    wh.forEach(r => {
      const day = parseInt(String(r.work_date).slice(8,10));
      const key = `${r.employee_id}_${day}`;
      // для гібрида (начальник складу) — лише фасовка; для відрядників — повна сума дня
      if (schemeById[r.employee_id] === 'warehouse_hybrid') {
        if (WAREHOUSE_PACK_HYBRID_IDS.includes(r.employee_id)) addComp(key, { pack: warehouseDayAmount(r).pack, fasovka: 0, exit: 0, hourPay: 0, hours: 0 });
        else addComp(key, { pack: 0, fasovka: fasovkaDayAmount(r), exit: 0, hourPay: 0, hours: 0 });
      } else if (schemeById[r.employee_id] === 'hourly' || schemeById[r.employee_id] === 'hourly_fixed') {
        // вантажник + фасовка: з warehouse_daily беремо ТІЛЬКИ скло/пластик (без упаковки/виходу)
        addComp(key, { pack: 0, fasovka: fasovkaDayAmount(r), exit: 0, hourPay: 0, hours: 0 });
      } else {
        const calc = warehouseDayAmount(r);
        addComp(key, { pack: calc.pack, fasovka: calc.fasovka, exit: calc.exit, hourPay: 0, hours: 0 });
      }
    });
    hr.forEach(r => {
      const emp = emps.find(e => e.id === r.employee_id);
      const dateStr = ymd(r.work_date);
      const rate = emp ? hourlyRateForDay(emp.base_rate, emp.prev_base_rate, emp.rate_change_date, dateStr) : 150;
      const day = parseInt(String(r.work_date).slice(8,10));
      const key = `${r.employee_id}_${day}`;
      const hours = parseFloat(r.hours)||0;
      addComp(key, { pack: 0, fasovka: 0, exit: 0, hourPay: hours*rate, hours });
    });

    nightRows.forEach(nr => {
      const a = nightDayAmount(nr);
      const day = parseInt(ymd(nr.work_date).slice(8,10));
      addComp(`${nr.employee_id}_${day}`, { night: a.total, nightOver: a.over });
    });

    const fmt = dd => `${String(dd).padStart(2,'0')}.${String(m).padStart(2,'0')}`;
    const payDateObj = useBiweekly
      ? (endDay => endDay <= 15 ? new Date(y, m - 1, 15) : new Date(y, m, 1))
      : (endDay => {
          // стара логіка: наступний понеділок після endDay
          let dt = new Date(y, m - 1, endDay);
          dt.setDate(dt.getDate() + 1);
          while (dt.getDay() !== 1) dt.setDate(dt.getDate() + 1);
          return dt;
        });
    const payDate = endDay => {
      const dt = payDateObj(endDay);
      return `${String(dt.getDate()).padStart(2,'0')}.${String(dt.getMonth()+1).padStart(2,'0')}`;
    };
    const payDateIso = endDay => payDateObj(endDay).toISOString().slice(0, 10);

    // всі дати виплат цього місяця — одним запитом підтягнути статус "виплачено"
    const payDateIsos = [...new Set(weeks.map(w => payDateIso(w.endDay)))];
    const empIds = emps.map(e => e.id);
    let paidRows = [];
    if (empIds.length && payDateIsos.length) {
      paidRows = await q(
        `SELECT employee_id, pay_date, paid, amount_override FROM warehouse_payout_status
         WHERE employee_id = ANY($1) AND pay_date = ANY($2)`,
        [empIds, payDateIsos]);
    }
    const paidMap = {}; // "empId_YYYY-MM-DD" -> true
    const overrideMap = {}; // "empId_YYYY-MM-DD" -> number|null
    paidRows.forEach(r => {
      if (r.paid) paidMap[`${r.employee_id}_${ymd(r.pay_date)}`] = true;
      if (r.amount_override != null) overrideMap[`${r.employee_id}_${ymd(r.pay_date)}`] = parseFloat(r.amount_override);
    });

    const buildBreakdownWeek = (scheme, comp) => {
      const items = [];
      const push = (label, amt) => { if (amt) items.push({ label, amount: Math.round(amt*100)/100 }); };
      if (scheme === 'piece_warehouse') {
        push('Упаковка', comp.pack);
        push('Фасовка', comp.fasovka);
        push('Вихід', comp.exit);
      } else if (scheme === 'warehouse_hybrid') {
        push('Упаковка', comp.pack);
        push('Фасовка', comp.fasovka);
      } else if (scheme === 'hourly' || scheme === 'hourly_fixed') {
        push(`Години × ставка (${comp.hours}г)`, comp.hourPay);
        push('Фасовка', comp.fasovka);
      }
      push('Ніч', comp.night);
      return items;
    };

    const weekRows = weeks.map(w => {
      const pdIso = payDateIso(w.endDay);
      const perEmp = emps.map(e => {
        const comp = { pack: 0, fasovka: 0, exit: 0, hourPay: 0, hours: 0, night: 0, nightOver: 0 };
        for (let dd = w.startDay; dd <= w.endDay; dd++) {
          const c = dayComp[`${e.id}_${dd}`];
          if (!c) continue;
          comp.pack += c.pack; comp.fasovka += c.fasovka; comp.exit += c.exit;
          comp.hourPay += c.hourPay; comp.hours += c.hours; comp.night += c.night; comp.nightOver += c.nightOver;
        }
        const sum = comp.pack + comp.fasovka + comp.exit + comp.hourPay + comp.night;
        const key = `${e.id}_${pdIso}`;
        const override = overrideMap[key] != null ? overrideMap[key] : null;
        return {
          employee_id: e.id, name: e.name, sum, night: r2(comp.night), night_over: r2(comp.nightOver),
          override, // ручна сума "факт виплачено", якщо задана — інакше null (тоді береться sum)
          pay: override != null ? override : sum, // фактична сума до виплати
          round20: Math.round(sum / 20) * 20, // підказка: округлення до найближчих 20 грн
          paid: !!paidMap[key],
          pay_date_iso: pdIso,
          breakdown: buildBreakdownWeek(schemeById[e.id], comp),
        };
      });
      const weekTotal = perEmp.reduce((a, p) => a + p.sum, 0);
      return {
        period: `${fmt(w.startDay)}–${fmt(w.endDay)}`,
        pay_date: payDate(w.endDay),
        pay_date_iso: pdIso,
        per_emp: perEmp,
        week_total: weekTotal,
      };
    });

    const empTotals = emps.map(e => {
      const calcTotal = weekRows.reduce((a, wr) => a + (wr.per_emp.find(p => p.employee_id === e.id)?.sum || 0), 0);
      const paidTotal = weekRows.reduce((a, wr) => a + (wr.per_emp.find(p => p.employee_id === e.id)?.pay || 0), 0);
      return { employee_id: e.id, name: e.name, total: calcTotal, paid_total: paidTotal, delta: Math.round((paidTotal - calcTotal) * 100) / 100 };
    });

    const nightVis = nightRows.filter(nr => emps.some(e => e.id === nr.employee_id));
    const nightMonth = {
      total: r2(nightVis.reduce((a, nr) => a + nightDayAmount(nr).total, 0)),
      over: r2(nightVis.reduce((a, nr) => a + nightDayAmount(nr).over, 0)),
      shifts: nightVis.length,
    };
    res.json({ year: y, month: m, emps: emps.map(e => ({ id: e.id, name: e.name })), weeks: weekRows, emp_totals: empTotals, night_month: nightMonth });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/finance/warehouse-payout-status  { employee_id, pay_date, paid }
// Галочка «виплачено» для складу, прив'язана до конкретної дати виплати
// (15-те або 1-ше наступного місяця), а не до calc_year/calc_month/payout_no
// як у основного payout_status.
app.put('/api/finance/warehouse-payout-status', requireFinance, async (req, res) => {
  try {
    const { employee_id, pay_date } = req.body;
    if (!employee_id || !pay_date) return res.status(400).json({ error: 'employee_id/pay_date required' });
    const paidProvided = Object.prototype.hasOwnProperty.call(req.body, 'paid');
    const overrideProvided = Object.prototype.hasOwnProperty.call(req.body, 'amount_override');
    const overrideVal = (req.body.amount_override === '' || req.body.amount_override == null) ? null : req.body.amount_override;
    const rows = await q(
      `INSERT INTO warehouse_payout_status (employee_id, pay_date, paid, amount_override, paid_at, updated_at)
       VALUES ($1,$2,$3,$4, CASE WHEN $3 THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (employee_id, pay_date)
       DO UPDATE SET paid = CASE WHEN $6 THEN $3 ELSE warehouse_payout_status.paid END,
                     amount_override = CASE WHEN $5 THEN $4 ELSE warehouse_payout_status.amount_override END,
                     paid_at = CASE WHEN $6 AND $3 THEN COALESCE(warehouse_payout_status.paid_at, NOW())
                                    WHEN $6 AND NOT $3 THEN NULL
                                    ELSE warehouse_payout_status.paid_at END,
                     updated_at=NOW()
       RETURNING *`,
      [employee_id, pay_date, req.body.paid === true, overrideVal, overrideProvided, paidProvided]
    );
    res.json({ ...rows[0], pay_date: ymd(rows[0].pay_date) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/finance/average?dept=admin&from=2026-06&to=2026-09[&exclude_new=1]
// Середня ЗП по відділу за діапазон місяців
app.get('/api/finance/average', requireFinance, async (req, res) => {
  try {
    const { dept, from, to, exclude_new, employee_ids } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from/to required (YYYY-MM)' });
    const [fy, fm] = from.split('-').map(Number);
    const [ty, tm] = to.split('-').map(Number);

    // перелік місяців у діапазоні
    const months = [];
    let yy = fy, mm = fm;
    while (yy < ty || (yy === ty && mm <= tm)) {
      months.push({ y: yy, m: mm });
      mm++; if (mm > 12) { mm = 1; yy++; }
    }

    const idFilter = employee_ids ? employee_ids.split(',').map(Number) : null;

    // рахуємо кожен місяць через ту саму логіку
    const perEmp = {}; // employee_id -> {name, dept, months:{'YYYY-MM':total}}
    for (const { y, m } of months) {
      const start = `${y}-${String(m).padStart(2,'0')}-01`;
      const end   = new Date(y, m, 0).toISOString().slice(0,10);
      let empSql = `SELECT e.id, e.name, e.level, e.start_date, d.code AS dept_code, d.name AS dept_name,
                           s.scheme_type, s.base_rate, s.norm_days, s.norm_type
                    FROM employees e
                    JOIN departments d ON d.id = e.department_id
                    LEFT JOIN salary_schemes s ON s.employee_id = e.id
                    WHERE e.is_active = true AND s.scheme_type='fixed_rate' AND s.base_rate>0`;
      const params = [];
      if (dept) { empSql += ` AND d.code=$${params.length+1}`; params.push(dept); }
      const emps = await hideRestrictedRows(req, await q(empSql, params));

      const sched = await q(
        `SELECT se.employee_id, se.entry_date, se.status
         FROM schedule_entries se
         WHERE se.entry_date BETWEEN $1 AND $2`, [start, end]);
      const schedByEmp = {};
      sched.forEach(r => {
        (schedByEmp[r.employee_id] = schedByEmp[r.employee_id] || [])
          .push({ entry_date: String(r.entry_date).slice(0,10), status: r.status });
      });
      const sal = await q(`SELECT * FROM salary_calc WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
      const salByEmp = {}; sal.forEach(s => salByEmp[s.employee_id] = s);
      const adjs = await q(`SELECT * FROM salary_adjustments WHERE calc_year=$1 AND calc_month=$2`, [y, m]);
      const adjByEmp = {}; adjs.forEach(a => { (adjByEmp[a.employee_id] = adjByEmp[a.employee_id] || []).push(a); });

      emps.forEach(emp => {
        if (idFilter && !idFilter.includes(emp.id)) return;
        if (exclude_new && (emp.level === 'new')) return;
        const calc = computeFixedRate({ base_rate: emp.base_rate, norm_days: emp.norm_days, norm_type: emp.norm_type },
                                      buildMonthEntries(y, m, schedByEmp[emp.id], emp.dept_code, emp.name, emp.start_date),
                                      salByEmp[emp.id], y, m, adjByEmp[emp.id], emp.start_date, emp.id);
        const rec = perEmp[emp.id] = perEmp[emp.id] || { employee_id: emp.id, name: emp.name, dept_name: emp.dept_name, months: {}, sum: 0, n: 0 };
        rec.months[`${y}-${String(m).padStart(2,'0')}`] = calc.total;
        rec.sum += calc.total; rec.n += 1;
      });
    }

    const people = Object.values(perEmp).map(r => ({
      ...r, avg: r.n ? r.sum / r.n : 0,
    }));
    const grandSum = people.reduce((a, p) => a + p.sum, 0);
    const grandN   = people.reduce((a, p) => a + p.n, 0);

    res.json({
      dept: dept || 'all',
      from, to,
      months: months.map(x => `${x.y}-${String(x.m).padStart(2,'0')}`),
      people,
      avg_per_person_month: grandN ? grandSum / grandN : 0,   // середня місячна на людину
      people_count: people.length,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const PORT = process.env.PORT || 3000;
// ── ODOO → ГРАФІК (автофакт продажів) ──
require('./odoo-sync').mount(app, { q, requireAuth, effectiveDeptCode });

app.listen(PORT, () => console.log(`✅ Schedule API on port ${PORT}`));
