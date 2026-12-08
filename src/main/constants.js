'use strict';

// ============================================================
// 核心常量（V1.2 规格，禁止随意修改）
// ============================================================

const PERIODS = Object.freeze({ eye: 20, water: 30, sit: 45 });
const SIT_WARN_MIN = 35;
const SNOOZE_STEP_MIN = 5;
const MAX_SNOOZE = 2;
const WORKDAY_CUTOFF_HOUR = 4;      // 04:00 工作日分界，不可配置
// 提醒弹窗整体窗口尺寸（含 10px 阴影留白，卡片本体 372×244）
const ALERT_SIZE = Object.freeze({ width: 392, height: 300 });
// 自绘确认框窗口尺寸（含 10px 阴影留白，卡片本体 380×208）
const CONFIRM_SIZE = Object.freeze({ width: 400, height: 228 });
const MAIN_SIZE = Object.freeze({ width: 720, height: 520 });
const MIN_SUMMARY_INTERVAL_MS = 5 * 60 * 1000;

const TYPES = Object.freeze(['eye', 'water', 'sit']);

const TYPE_LABEL = Object.freeze({
  eye: '护眼',
  water: '补水',
  sit: '久坐'
});

const TIMER_STATES = Object.freeze({
  IDLE: 'IDLE',
  RUNNING: 'RUNNING',
  ALERTING: 'ALERTING',
  FROZEN: 'FROZEN'
});

// ============================================================
// 默认配置（config.json schema_version = 2）
// ============================================================

const DEFAULT_CONFIG = Object.freeze({
  schema_version: 2,
  setup_done: false,
  workday_cutoff: 4,
  schedule: { am_start: '09:00', am_end: '12:00', pm_start: '13:30', pm_end: '18:00' },
  body: { height_cm: 170, weight_kg: 65.0, use_algorithm: true, manual_target_ml: null },
  toggles: { eye: true, water: true, sit: true },
  presentation: {
    sound: 'builtin1',
    volume: 50,
    balloon: true,
    auto_close_sec: 90,
    fullscreen: false,
    effect_opacity: 80
  },
  idle: { enabled: true, threshold_min: 3, strategy: 'A' },
  cup_ml: 200,
  scene: { nap_wake: false, overtime_hours: 1, focus_min: 30, meeting_min: 30 },
  system: { autostart: true, start_minimized: true, dark: false },
  rest_days: { mode: 'weekly', workdays: [1, 2, 3, 4, 5] }
});

// ============================================================
// 标准文案（FR-03 / 附录 B / 第九节）
// ============================================================

const COPY = Object.freeze({
  reminder: {
    eye: {
      body: '已连续看屏 20 分钟。请看向 6 米外的远处物体，保持 20 秒，并刻意多眨几次眼。',
      guide: [
        '①远眺 6 米外 20 秒',
        '②用力眨眼 5 次',
        '③眼球顺/逆时针各转 3 圈',
        '④建议屏幕略低于视线、亮度与室内光接近'
      ]
    },
    water: {
      body: '到补水时间了。请少量分次饮用，不要一次性大量猛灌。今日参考目标 {target} ml，已喝 {drunk} ml。',
      guide: [
        '①小口慢饮 100–200 ml',
        '②运动后或天气炎热可适当增加',
        '③睡前 1 小时减少大量饮水'
      ]
    },
    sit: {
      body: '已经连续静坐 45 分钟。请起身站立，活动肩颈、腰背与手腕，走动 1–2 分钟。',
      guide: [
        '①站立踮脚 20 次',
        '②扩胸 10 次',
        '③颈后缓慢后仰 5 秒×3 组',
        '④腰背左右侧屈各 5 次',
        '⑤双手手腕顺/逆时针各绕环 5 圈',
        '⑥十指用力张开再握拳 8 次'
      ]
    },
    sitSecond: {
      body: '已超过健康坐姿时长，请尽快起身。',
      guide: []
    },
    wake: {
      body: '午睡结束，身体还在低速运转。请起身接一杯水，望向窗外 20 秒，帮自己切换回工作节奏。',
      guide: ['①站立伸展 30 秒', '②冷水洗脸或洗手', '③缓慢深呼吸 3 次']
    }
  },
  toast: {
    started: '已开始运行，已最小化到托盘',
    scheduleUpdated: '作息已更新，今日后段提醒已重新排布',
    crossMidnight: '暂不支持跨零点作息，请检查上下班时间',
    configCorrupt: '配置文件已损坏，已回滚到上次可用配置',
    recordsCorrupt: '记录文件部分损坏，已隔离异常行',
    resumed: '已从休眠恢复，计时已校正',
    previewHint: '以下为预计提醒，实际可能因操作偏移'
  },
  summary: {
    title: '今天辛苦了，这是你的健康小结',
    overtimeTitle: '加班结束，先照顾一下自己',
    yesterdayCard: '昨日下班小结（点击查看）'
  },
  // 倒计时归零到点提示：与常规提醒弹窗共用窗口，但不写健康事件
  notice: {
    offwork: {
      toast: '到下班时间了，今天的提醒已全部结束',
      title: '到下班时间了',
      headline: '下班倒计时已归零',
      bodies: [
        '今天的护眼、补水、久坐提醒已全部完成，辛苦了。',
        '离开前记得起身活动、补充一杯水，让身体慢慢切换回休息节奏。'
      ],
      guides: ['①远眺 6 米外放松双眼', '②小口补充一杯水', '③起身舒展肩颈与腰背']
    },
    overtimeEnd: {
      toast: '加班时段已结束，记得早点休息',
      title: '加班结束',
      headline: '加班倒计时已归零',
      bodies: [
        '本次加班时段已结束，今天的提醒到此为止。',
        '长时间伏案后请给眼睛和腰背一点放松时间。'
      ],
      guides: ['①闭眼休息 1 分钟', '②起身走动 2 分钟', '③尽快离开工位休息']
    },
    suppressed: {
      toast: '提醒已到点（当前为免打扰/全屏，未弹窗）'
    }
  },
  // 全屏动画特效文案（纯图形动画，非字幕弹幕）
  effect: {
    start:      { badge: '开 工',   title: '上班啦',   sub: '新的一天，先喝口水，坐直一点，慢慢进入节奏' },
    startPm:    { badge: '下 午 场', title: '下午开工', sub: '午休结束，起身舒展一下，再接再厉' },
    eye:        { badge: '护 眼',   title: '该护眼了', sub: '看向 6 米外的远处，保持 20 秒，多眨几次眼' },
    water:      { badge: '补 水',   title: '喝点水吧', sub: '小口慢饮 100–200 ml，别一次猛灌' },
    sit:        { badge: '起 身',   title: '站起来啦', sub: '活动肩颈、腰背与手腕，走动 1–2 分钟' },
    end:        { badge: '收 工',   title: '下班啦',   sub: '今天辛苦了，起身活动一下，慢慢切换回休息' },
    overtimeEnd:{ badge: '加 班 结 束', title: '加班结束', sub: '长时间伏案后，给眼睛和腰背一点放松时间' }
  }
});

// 免责六条（关于页常驻）
const DISCLAIMERS = Object.freeze([
  {
    title: '饮水建议',
    text: '本软件推荐的饮水量基于身高体重与静坐办公场景估算，仅供参考，不构成医疗建议。肾病、心衰、高血压、孕期、哺乳期或大量出汗人群，请以医生建议为准。'
  },
  {
    title: '久坐与护眼提醒',
    text: '本软件为健康习惯辅助工具，不能治疗或预防任何疾病，不能替代眼科、骨科诊疗。'
  },
  {
    title: '重复性劳损提示',
    text: '长时间使用鼠标键盘可能导致手腕、手指的重复性劳损（如腕管不适、腱鞘炎）。本软件随久坐提醒提供的腕部动作指引仅为一般性放松建议，不能替代诊疗；如出现持续疼痛、麻木，请及时就医。'
  },
  {
    title: '隐私说明',
    text: '所有数据仅存储在本机，软件不联网、不上传、不采集您的身高体重与作息信息。空闲检测仅读取系统空闲时长，不读取任何输入内容。'
  },
  {
    title: '使用风险',
    text: '用户可随时关闭任一提醒；因忽略提醒导致的健康问题由用户自行承担。'
  },
  {
    title: '下班后建议说明',
    text: '下班小结中的活动与作息建议为一般性健康生活方式提示，基于您当日的本地记录生成，不构成医疗、运动处方或营养建议。有基础疾病、正在康复或孕期人群，请遵医嘱调整。'
  }
]);

// 健康依据（关于页，只读展示）
const HEALTH_BASIS = Object.freeze([
  { name: '护眼 20 分钟', basis: '20-20-20 法则：每 20 分钟远眺 6 米外至少 20 秒，有助于缓解视疲劳。' },
  { name: '补水 30 分钟', basis: '少量分次饮水比一次性大量饮水更易被身体吸收利用。' },
  { name: '久坐 45 分钟', basis: '久坐 30–60 分钟后起身活动，有助于改善局部血液循环。' }
]);

// 下班后建议规则（FR-17 / 6.7）
const ADVICE_RULES = Object.freeze([
  {
    id: 'water',
    test: (s, target) => target > 0 && s.water_ml < target * 0.6,
    text: '晚饭前后分次补 300–500 ml 白水，睡前 1 小时停止大量饮水（约 5 分钟）。'
  },
  {
    id: 'sit',
    test: (s, ctx) => s.max_sit_min >= 60 || (ctx.expectedSit > 0 && s.sit_cnt < ctx.expectedSit / 2),
    text: '晚饭后快走 15–20 分钟，或做 5 分钟髋部/腘绳肌拉伸（见下班版图文）。'
  },
  {
    id: 'eye',
    test: (s, ctx) => ctx.eyeRate < 0.6 || s.max_focus_min >= 90,
    text: '下班后 1 小时内尽量不再近距离看屏；睡前 1 小时减少屏幕使用。'
  },
  {
    id: 'overtime',
    test: (s, ctx) => ctx.overtimeMin >= 120,
    text: '今天加班较久，优先做 5–10 分钟温和拉伸、补充水分并提前入睡，先不叠加运动强度。'
  },
  {
    id: 'good',
    test: (s, ctx) => ctx.completionRate >= 0.8,
    text: '今天节奏保持得很好，维持当前作息与喝水频率就够了。'
  }
]);

const EVIDENCE_LEVELS = Object.freeze([
  { level: '强证据', items: '久坐后起身、规律补水、减少睡前屏幕、保证睡眠' },
  { level: '中等证据', items: '晚饭后步行、肩颈腕放松拉伸（措辞为“有助于/建议尝试”）' }
]);

module.exports = {
  PERIODS,
  SIT_WARN_MIN,
  SNOOZE_STEP_MIN,
  MAX_SNOOZE,
  WORKDAY_CUTOFF_HOUR,
  ALERT_SIZE,
  CONFIRM_SIZE,
  MAIN_SIZE,
  MIN_SUMMARY_INTERVAL_MS,
  TYPES,
  TYPE_LABEL,
  TIMER_STATES,
  DEFAULT_CONFIG,
  COPY,
  DISCLAIMERS,
  HEALTH_BASIS,
  ADVICE_RULES,
  EVIDENCE_LEVELS
};
