import { careDay, FEEDING_DAY_START, isK1DoseName, MILK_TYPES, summarizeCare } from '../care.js';
import { addDays, cnDate, daysBetween, parseYmd } from '../dates.js';
import { ageOnDate } from '../growth.js';
import { infantGrowthRange } from '../infant-growth-reference.js';
import { esc } from '../ui.js';
import { addMonths } from '../vaccines.js';

const REPORT_WEEKDAY = 5; // 周五 08:00，最近完成的周期为周四
const SEX_LABELS = { male: '男宝', female: '女宝' };
const ml = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const measurement = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const number = (value) => ml.format(value);

const growthSource = ['国家卫健委《7岁以下儿童生长标准》',
  'https://www.nhc.gov.cn/cms-search/downFiles/e38068f0a62d4a1eb1bd451414444ec1.pdf'];
const feedingSource = ['国家卫健委《婴幼儿营养喂养评估服务指南》',
  'https://www.gov.cn/zhengce/zhengceku/202502/content_7002872.htm'];
const beijingFeeding = ['北京儿童医院喂养参考',
  'https://wjw.beijing.gov.cn/bmfw_20143/jkzs/jksh/202109/t20210926_2502483.html'];
const shanghaiFeeding = ['上海市《0～6 岁儿童营养指导技术规范》',
  'https://www.shanghai.gov.cn/cmsres/ea/ea4f403df606431ebf7c727dc927f199/0ab6f390a2f617b0ed38efffb43f9cc7.pdf#page=13'];
const stoolSource = ['北京妇幼保健院大便观察指南',
  'https://www.beijing.gov.cn/fuwu/bmfw/jhsyfwzdzx/jkbj/fy/201704/t20170410_1839781.html'];
const vitaminSource = ['国家卫健委《3岁以下婴幼儿健康养育照护指南》',
  'https://www.cqyc.gov.cn/bm/qwsjkw_87651/zwgk_87667/zfxxgkml0_168740/jczwgk_166774/wsjk/fwzn/fyfw/202308/t20230829_12281467.html'];
const pediatricFeedingSource = ['中华医学会《0～3岁婴幼儿喂养建议》',
  'https://seleguide.yiigle.com/uploads/guide_html/0%EF%BD%9E3%E5%B2%81%E5%A9%B4%E5%B9%BC%E5%84%BF%E5%96%82%E5%85%BB%E5%BB%BA%E8%AE%AE(%E5%9F%BA%E5%B1%82%E5%8C%BB%E5%B8%88%E7%89%88).html'];
const adSource = ['中国儿童维生素 A、D 专家共识（2024）',
  'https://cjchc.xjtu.edu.cn/CN/10.11852/zgetbjzz2024-0279'];
const k1Source = ['口服维生素 K 预防婴儿出血专家共识（2024）',
  'https://www.sinomed.ac.cn/article.do?ui=2024377933'];
const probioticSource = ['益生菌儿科临床应用循证指南',
  'https://www.zgsyz.com/zgsyek/CN/Y2024/V39/I1/1'];

function ageMonths(birthday, date) {
  if (!birthday || date < birthday) return -1;
  const [year, month] = date.split('-').map(Number);
  const [birthYear, birthMonth] = birthday.split('-').map(Number);
  const months = (year - birthYear) * 12 + month - birthMonth;
  return date < addMonths(birthday, months) ? months - 1 : months;
}

function milkReference(months) {
  // 国家指南列出整月随访节点，2、4、5 月龄用北京儿童医院的相应区间。
  const references = {
    1: [600, 700, feedingSource], 2: [500, 750, beijingFeeding], 3: [800, 900, feedingSource],
    4: [800, 1000, beijingFeeding], 5: [750, 1000, beijingFeeding], 6: [800, 1000, feedingSource],
    8: [700, 800, feedingSource], 12: [600, 700, feedingSource],
    18: [400, 600, feedingSource], 24: [400, 600, feedingSource],
  };
  return references[months];
}

function bottleDetail({ totals, daysWithValues, milkByType }, months) {
  const perFeed = months === 1 ? '90' : months >= 2 && months <= 3 ? '120' : months >= 4 && months <= 5 ? '150' : months === 6 ? '180–200' : '';
  const logged = totals.bottle ? `已记瓶喂日均 ${number(totals.bottleMl / daysWithValues.bottleMl)} mL/天（${daysWithValues.bottleMl} 天），平均每瓶 ${number(totals.bottleMl / totals.bottle)} mL。` : '';
  const estimate = perFeed ? `上海市指导资料中，${months} 月龄足月婴儿人工喂养约 ${perFeed} mL/次。混合喂养的每瓶加奶量随亲喂情况调整。` : '';
  const formulaContext = milkByType.length === 1 && milkByType[0][0] === MILK_TYPES.formula && !totals.nursing && perFeed
    ? '已记录的每瓶可作粗略对照，单次奶量允许随食欲波动。' : '';
  return [logged, estimate, formulaContext].filter(Boolean).join('');
}

function assessMilk(week, previous, months) {
  const { totals, daily, daysWithValues } = week;
  const days = daily.filter((day) => day.nursing || day.bottle);
  const unknownNursing = totals.nursing - totals.nursingMeasured;
  const reference = milkReference(months);
  const sources = new Set([...(reference ? [reference[2]] : []), shanghaiFeeding]);
  const referenceText = reference
    ? `国内资料给出 ${months} 月龄混合或人工喂养的每日总奶量参考约 ${reference[0]}–${reference[1]} mL，包含母乳和配方奶。`
    : '国内指南按关键月龄给出总奶量参考。按需观察吃奶情况、尿量和生长趋势。';
  const context = `近 7 天 · ${cnDate(daily[0].date, true)}—${cnDate(daily.at(-1).date)} · 与统计截止日期同步`;
  const detail = bottleDetail(week, months);
  const observations = [detail, referenceText];

  if (totals.bottle && previous.totals.bottle && daysWithValues.bottleMl >= 3 && previous.daysWithValues.bottleMl >= 3) {
    const difference = totals.bottleMl / daysWithValues.bottleMl - previous.totals.bottleMl / previous.daysWithValues.bottleMl;
    const rounded = Math.round(Math.abs(difference));
    observations.push(rounded
      ? `与前一周各自有记录日相比，瓶喂日均${difference > 0 ? '多' : '少'} ${rounded} mL，亲喂量和漏记也会影响解读。`
      : '两周有记录日的瓶喂日均接近。');
  }

  let result = '本期奶量记录不足';
  if (unknownNursing) {
    result = '总摄入量暂无法判断';
    observations.unshift(`有 ${unknownNursing} 次亲喂未量奶。可结合实际尿量和连续体重，判断喂养是否充足。`);
    if (!totals.bottle && months >= 1 && months <= 3) {
      observations.push('若为纯母乳喂养，国家指南参考按需亲喂及有效吞咽，3 月龄内通常每日约 8–10 次或更多。');
      sources.add(feedingSource);
    }
  } else if (days.length) {
    const dailyMean = (totals.bottleMl + totals.nursingMl) / days.length;
    const position = reference && (dailyMean < reference[0] ? '低于' : dailyMean > reference[1] ? '高于' : '在');
    result = position ? `已记录的日均奶量${position}${position === '在' ? '参考范围内' : '参考范围'}` : '本期有实测奶量';
    observations.unshift(`${days.length} 个有喂养记录的周期平均 ${number(dailyMean)} mL/天。只有全天奶量都已记录时，才可用这个数判断实际总摄入。`);
  }
  return { title: '奶量够不够', context, result, observations, sources: [...sources] };
}

function assessDiapers(week, weekRecords, months) {
  const urineDays = week.daily.filter((day) => day.urine > 0);
  const hasUrineReference = months >= 1 && months < 12;
  const sixOrMore = urineDays.filter((day) => day.urine >= 6).length;
  const urine = !urineDays.length ? '小便暂无记录。'
    : hasUrineReference ? `有小便记录的 ${urineDays.length} 天里，${sixOrMore} 天记到至少 6 次。北京儿童医院将每日约 6–7 次排尿与生长情况一起用于观察喂养。漏记、换尿布次数和实际排尿次数会有差别。`
    : `有 ${urineDays.length} 天记了小便。尿量还要结合平时情况和实际尿湿程度观察。`;
  const stools = weekRecords.filter((record) => record.kind === 'stool');
  const softer = stools.filter(({ stool }) => stool === 'soft' || stool === 'formed').length;
  const hard = stools.filter(({ stool }) => stool === 'hard').length;
  const loose = stools.filter(({ stool }) => stool === 'loose').length;
  const marked = softer + hard + loose;
  const stool = !stools.length ? '大便暂无记录。'
    : marked ? `大便有 ${marked} 条标了性状，软便或成形 ${softer} 条、偏硬 ${hard} 条、稀便 ${loose} 条。便次可随月龄和喂养方式变化，持续干硬且排便费力，或突然反复出现水样便，更值得关注。`
    : '大便记录暂无性状。结合是否柔软、排便是否费力和与平日相比的变化，才能更好地判断。';

  let result = '尿便待结合性状和实际尿量观察';
  if (!stools.length && !urineDays.length) result = '本期尿便记录不足';
  else if (hard || loose) result = '记录到偏硬或偏稀的大便';
  else if (softer && hasUrineReference && sixOrMore > 0) result = '有软便或成形记录，小便部分日期达到观察值';
  else if (softer) result = '已标注的大便为软便或成形';
  const signs = '如果实际尿量明显减少、吃奶明显变差，或出现血便、灰白便，请及时联系儿科。';
  return { title: '大小便是否正常', result, observations: [urine, stool, signs], sources: [beijingFeeding, stoolSource] };
}

function growthMetric(records, key, birthday, sex) {
  const latest = records.find((record) => record[key] > 0);
  if (!latest) return null;
  const previous = records.find((record) => record.date < latest.date && record[key] > 0);
  const months = ageMonths(birthday, latest.date);
  return {
    value: latest[key], date: latest.date, months, range: infantGrowthRange(sex, key, months),
    change: previous ? Math.round((latest[key] - previous[key]) * 100) / 100 : null,
    days: previous ? daysBetween(previous.date, latest.date) : null,
  };
}

function growthBand(value, range) {
  if (!range) return '';
  if (value < range[0]) return '低于参考区间';
  if (value >= range[1]) return '达到或高于参考区间上界';
  return '位于参考区间';
}

function describeMeasurement(label, unit, reading) {
  if (!reading) return `${label}暂无实测。`;
  const { value, date, months, range, change, days } = reading;
  const context = range ? `。${months} 整月龄时，${growthBand(value, range)}（${range.join('–')} ${unit}）` : '';
  const trend = change === null ? '' : `，与 ${days} 天前相比${change === 0 ? '持平' : `${change > 0 ? '增加' : '减少'} ${measurement.format(Math.abs(change))} ${unit}`}`;
  return `${label} ${measurement.format(value)} ${unit}（${cnDate(date)}实测）${context}${trend}。`;
}

function assessGrowth(weight, height, measurements, birthday, sex) {
  const sameMeasurement = measurements.find((record) => record.weight > 0 && record.height > 0);
  const proportionalRange = sameMeasurement && infantGrowthRange(sex, 'weightForLength', ageMonths(birthday, sameMeasurement.date), sameMeasurement.height);
  const proportional = proportionalRange
    ? `${cnDate(sameMeasurement.date)}同次实测，若用卧位身长，${sameMeasurement.height} cm 对应的体重参考约 ${proportionalRange.join('–')} kg，${sameMeasurement.weight} kg ${growthBand(sameMeasurement.weight, proportionalRange)}。`
    : '';
  let result = '生长资料待补充';
  if (weight || height) {
    const checks = [[weight?.value, weight?.range], [height?.value, height?.range], [sameMeasurement?.weight, proportionalRange]]
      .filter(([, range]) => range);
    if (checks.length) {
      const outOfRange = checks.some(([value, range]) => value < range[0] || value >= range[1]);
      result = outOfRange ? '有实测值在参考区间之外或达到上界' : '可对照的实测值在参考区间内';
    } else {
      result = (!birthday || !Object.hasOwn(SEX_LABELS, sex)) ? '补齐生日和性别后可对照' : '当前实测超出报告支持的月龄';
    }
  }
  const observations = [describeMeasurement('体重', 'kg', weight), describeMeasurement('身长', 'cm', height), proportional];
  if (weight?.range || height?.range) {
    observations.push('年龄别参考采用国标 −2 至 +2 个标准差，身长别体重采用 −2 至 +1 个标准差按整厘米对照。2 岁以下用卧位身长，单次落点需结合连续曲线。若是早产儿或持续偏离，请由儿保医生按实际情况复核。');
  }
  return { title: '身长和体重是否在范围内', result, observations, sources: [growthSource] };
}

function assessSupplements(doses, legacyDoses, months) {
  const groups = [
    ['维生素AD', (name) => /^(?:维生素|维他命)?AD(?:滴剂|胶囊|软胶囊)?$/i.test(name)],
    ['维生素D/D3', (name) => /^(?:维生素|维他命)?D[23]?(?:滴剂|胶囊|软胶囊)?$/i.test(name)],
    ['维生素K1', isK1DoseName],
    ['益生菌', (name) => name.includes('益生菌')],
    ['铁剂', (name) => /铁剂|亚铁|铁滴剂/.test(name)],
  ];
  const normalizeName = (name) => String(name || '').normalize('NFKC').replace(/\s+/g, '');
  const related = (index) => doses.filter(({ name }) => groups[index][1](normalizeName(name)));
  const overlap = new Set(related(0).map((record) => record.date).filter((date) => related(1).some((record) => record.date === date)));
  const coverage = groups.flatMap(([label, matches], index) => {
    const actual = related(index).length;
    const legacy = legacyDoses.filter(({ title }) => matches(normalizeName(title))).length;
    return actual || legacy ? [`${label}${actual ? `已记 ${actual} 次` : ''}${legacy ? `（旧用药或日程完成 ${legacy} 条）` : ''}`] : [];
  });
  const hasOther = doses.some(({ name }) => !groups.some(([, matches]) => matches(normalizeName(name))));
  const current = coverage.length ? coverage.join('、') + '。' : '本期暂无可识别的补充剂记录。';
  const vitaminD = months < 12
    ? '国家卫健委指南将维生素 D 列为足月婴儿常规补充项目，医生指导下参考 400 IU/天。'
    : '维生素 D 的方案需结合年龄、膳食和儿保医嘱核对。';
  const k1 = months >= 3
    ? '已满 3 月龄后，如仍有每周口服 K1 安排，和开方医生核对是否到疗程终点。'
    : '国内 2024 年专家共识包含生后前 3 个月的每周口服 K1 预防方案。是否适用及何时结束，需结合出生时的预防记录和原医嘱。';
  const iron = months < 0 ? '补铁参考需先填写出生日期。'
    : months < 6 ? '足月儿补铁是否需要结合风险评估。早产、低出生体重或已知缺铁时，应按儿保医生的方案。'
    : '满 6 月龄后，国内指南建议在辅食中增加富铁食物。是否另用铁剂要结合儿保评估。';
  const observations = [
    current,
    `核对维生素AD和D。${vitaminD} ${overlap.size ? `有 ${overlap.size} 天同时记录 AD 和 D 类制剂，需核对是否重复。` : '若再用 D3，先核对 AD 标签中已含的维生素 D。'}服用次数无法核实国际单位或实际摄入量。`,
    k1,
    '关于益生菌，国内儿科指南按适应证和菌株选择。月龄本身无法判断需不需要每天吃，按原用途和医生交代的疗程核对。',
    `${iron}${months >= 0 && months < 12 ? '健康足月婴儿奶量充足时，一般无需额外补钙。' : ''}`,
    hasOther ? '本期另有用药，需按原用途与处方核对。' : '',
  ];
  return { title: '用药和补充剂是否需要', result: overlap.size ? '优先核对 AD 和 D 的重复成分' : '按月龄核对常规补充和疗程',
    observations, sources: [vitaminSource, adSource, k1Source, probioticSource, pediatricFeedingSource] };
}

export function feedingAnalysis(records, growth, { babyName, babyBirthday, babySex }, cycle, legacyDoses = [],
  milkWeek = summarizeCare(records, [], addDays(cycle, -1), 7)) {
  const sinceRefresh = (parseYmd(cycle).getDay() + 7 - REPORT_WEEKDAY) % 7;
  const cutoff = addDays(cycle, -sinceRefresh);
  const last = addDays(cutoff, -1);
  const start = addDays(cutoff, -7);
  const milkLast = milkWeek.daily.at(-1).date;
  const previousLast = addDays(milkWeek.daily[0].date, -1);
  const previousStart = addDays(previousLast, -6);
  const weekRecords = [];
  const previousRecords = [];
  for (const record of records) {
    if (record.deleted || record.kind === 'sleep') continue;
    const day = careDay(record);
    if (day >= start && day <= last) weekRecords.push(record);
    if (day >= previousStart && day <= previousLast) previousRecords.push(record);
  }
  const week = milkLast === last ? milkWeek : summarizeCare(weekRecords, [], last, 7);
  const previous = summarizeCare(previousRecords, [], previousLast, 7);
  const months = ageMonths(babyBirthday, cutoff);
  const measurements = growth.filter((record) => !record.deleted && record.date && record.date <= last &&
    (!babyBirthday || record.date >= babyBirthday))
    .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt - a.updatedAt);
  const weight = growthMetric(measurements, 'weight', babyBirthday, babySex);
  const height = growthMetric(measurements, 'height', babyBirthday, babySex);
  return {
    start, last, next: addDays(cutoff, 7), name: babyName || '宝宝',
    age: ageOnDate(babyBirthday, cutoff), sex: SEX_LABELS[babySex] || '',
    weight, height,
    sections: [
      assessMilk(milkWeek, previous, ageMonths(babyBirthday, addDays(milkLast, 1))),
      assessDiapers(week, weekRecords, months),
      assessGrowth(weight, height, measurements, babyBirthday, babySex),
      assessSupplements(weekRecords.filter((r) => r.kind === 'dose'), legacyDoses.filter(({ date }) => date >= start && date <= last), months),
    ],
  };
}

export function renderFeedingAnalysis({ start, last, next, name, age, sex, sections }) {
  return `<section class="card care-analysis" aria-labelledby="care-analysis-title">
    <h2 id="care-analysis-title">健康评估报告</h2>
    <p class="small muted">每周评估 ${cnDate(start, true)}—${cnDate(last)} · 下次 ${cnDate(next)} ${FEEDING_DAY_START} 更新</p>
    <p class="care-analysis-profile">${[name, age || '月龄待填写', sex || '性别待填写'].map(esc).join(' · ')}</p>
    ${sections.map(({ title, context, result, observations, sources }) => `<section class="care-assessment">
      <h3>${esc(title)}</h3>
      ${context ? `<p class="small muted">${esc(context)}</p>` : ''}
      <p class="care-assessment-result">${esc(result)}</p>
      ${observations.filter(Boolean).map((item) => `<p>${esc(item)}</p>`).join('')}
      <details class="care-assessment-sources">
        <summary>参考依据</summary>
        <ul>${sources.map(([label, url]) => `<li><a class="care-link" href="${esc(url)}" rel="noopener noreferrer" target="_blank">${esc(label)}</a></li>`).join('')}</ul>
      </details>
    </section>`).join('')}
    <p class="small muted care-analysis-note">报告用已记录的数据做家庭观察参考。若有持续异常或对原疗程有疑问，请和儿保医生核对。</p>
  </section>`;
}
