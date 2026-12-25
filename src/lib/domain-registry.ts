/**
 * Domain Intelligence Registry
 * Plug-and-play domain presets for universal multi-brand growth OS.
 *
 * Supported domains:
 * - saju_viral: Saju mechanics, true solar time, 3-option lotto dilemmas
 * - career_decision: Career inflection points, salary masking burnout, scapegoat traps
 * - product_growth: Workflow time waste, before/after ROI, free trial/signup
 * - saas_b2b: Fragmented tooling costs, manual spreadsheet leaks, book a demo
 * - ecommerce_d2c: Low-quality comparison, craft transparency, direct purchase
 */

import type { ContentTrack } from "./quota-bandit-router";
import { isNewYearModeId } from "./new-year/new-year-season";
import { hasThreadPartMarker } from "./thread-splitter";

export interface DomainFormulaConfig {
  id: string;
  name: string;
  track: ContentTrack;
  weight: number;
  instruction: string;
  hookArchetype: string;
  forbiddenKeywords: string[];
}

// Hangul stays blocked on the English account; "Saju" is allowed because it is the product's differentiator.
const GLOBAL_FORBIDDEN_KEYWORDS = ["대운", "사주", "도화살"];
// Shared with the remediation rewrite checklist so generation and rewrite can't drift apart again.
// No example sentence: every formula copied the old one ("Your zodiac animal is probably wrong.") into the same post.
// 2026-11-06 peer comparison (64 astrology accounts): half their posts start from the reader's Western sign or element
// group (1.6x likes) and 1% use Eastern terms, while 61% of ours opened on saju vocabulary. The old "flip an
// assumption" rule also made "X is not Y" our default opener. So: start from what the reader uses, then add saju.
export const ENGLISH_HOOK_RULE =
  "line 1 is the hook alone on its own line, under 60 characters, starting from what the reader already uses: their sign or element group, their big three, or a planet or season, " +
  "or a call-out, a feeling right now, or one flattering or funny verdict about them: no question mark, no 'vs'";
const GLOBAL_FRAME_RULE =
  "Write for people who already love Western astrology: start from their sign, element group, big three or a current transit, then add Korean saju as the extra layer they haven't seen. " +
  "Never claim a Western sign equals a saju element or animal: saju reads the birth date and hour itself. Don't debunk Western astrology or the reader. Romanize any Korean term and gloss it in one line. No Hangul. " +
  "Leave the zodiac year boundary (when the animal year starts, January or early February birthdays) out unless this formula is about it.";
// Body length and ending are per formula. One shared A/B ending made the 12-line list and the
// send-it-to-them post collapse into the same generic A/B post, and the rewrite enforced it again.
// 2026-11-06 audit (cosmicpath-global, 60 days): 82 of 113 posts ran 390+ characters (median 15 views) against 38 for
// 150-260; posts ending in the shared A/B + "Which one are you?" closing had half the views of the rest (10 vs 20).
// So the default is short and ends on a statement, and ENGLISH_MAX_CHARS enforces the length in the gate.
const DEFAULT_ENGLISH_SHAPE =
  "Then one sentence per line, a blank line between ideas, 150-280 characters in total. " +
  "End on one flat, quotable line: no question, and no 'A) ' / 'B) ' option lines.";
const ENGLISH_FORMULA_SHAPES: Record<string, string> = {
  all_twelve_series:
    "Then a blank line and exactly 12 lines in zodiac order (Rat, Ox, Tiger, Rabbit, Dragon, Snake, Horse, Goat, Monkey, Rooster, Dog, Pig), each 'Animal: verdict' under 30 characters. " +
    "Then a blank line and one closing line asking readers to save this and find their animal. Whole post under 450 characters. No 'A) ' or 'B) ' option lines.",
  element_bridge:
    "Then 3-5 short lines, a blank line between ideas, 150-280 characters in total. " +
    "End with one line asking which element they are. No 'A) ' or 'B) ' option lines.",
  check_in:
    "Then 2-4 short lines, 120-260 characters in total. The last line asks readers to reply with their animal or element. No 'A) ' or 'B) ' option lines.",
  sky_now:
    "Then 3-5 short lines, a blank line between ideas, 150-280 characters in total. Name one date from [Sky data] in the first two lines. " +
    "Then one validating line, and end with a short check-in question about how this week is landing for them. No 'A) ' or 'B) ' option lines.",
  zodiac_lore:
    "Then the story in 4-6 short lines, 200-400 characters in total, ending on one line about people born in that animal year. No 'A) ' or 'B) ' option lines.",
  two_birthday_compatibility:
    "Then one sentence per line, a blank line between ideas, 150-280 characters in total. " +
    "The last line asks the reader to send this to that person. No 'A) ' or 'B) ' option lines.",
};

// Hard length cap per English formula (root part), enforced by the generation gate. List and story shapes need more room.
const ENGLISH_MAX_CHARS_DEFAULT = 300;
const ENGLISH_MAX_CHARS_BY_FORMULA: Record<string, number> = { all_twelve_series: 450, zodiac_lore: 420 };

export function englishMaxChars(formulaId: string): number {
  return ENGLISH_MAX_CHARS_BY_FORMULA[formulaId] ?? ENGLISH_MAX_CHARS_DEFAULT;
}

// A line opening with one of these leans on the line above it, so that line can't be dropped.
const LEANS_ON_PREVIOUS_LINE = /^(?:and|but|so|because|that|this|these|those|it|they|then|which|or|yet|instead)\b/i;

/**
 * Last resort for a draft still slightly over the cap after every retry: drops the shortest single body line that brings it
 * under. The first two lines (hook and saju detail) and the closing line always stay. Null when no single line does it.
 */
export function trimToEnglishMax(formulaId: string, post: string): string | null {
  // Formulas with their own cap are the 12-line list and the legend story: a missing line breaks both.
  if (ENGLISH_MAX_CHARS_BY_FORMULA[formulaId] || hasThreadPartMarker(post)) return null;
  const lines = post.split("\n").map((line) => line.trim());
  const filled = lines.flatMap((line, index) => (line ? [index] : []));
  const candidates = filled
    .slice(2, -1)
    .filter((index) => !LEANS_ON_PREVIOUS_LINE.test(lines[filled[filled.indexOf(index) + 1]]))
    .sort((a, b) => lines[a].length - lines[b].length);
  for (const index of candidates) {
    const trimmed = lines.filter((_, i) => i !== index).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (trimmed.length <= englishMaxChars(formulaId)) return trimmed;
  }
  return null;
}

export function englishShapeRule(formulaId: string): string {
  return ENGLISH_FORMULA_SHAPES[formulaId] ?? DEFAULT_ENGLISH_SHAPE;
}

function globalHybridRule(formulaId: string): string {
  return `${GLOBAL_FRAME_RULE} Format for a phone feed: ${ENGLISH_HOOK_RULE}. ${englishShapeRule(formulaId)} ` +
    "This length and ending override any generic length, list or ending rule later in the prompt. The first comment must end with a question.";
}

export interface DomainPresetConfig {
  domainId: string;
  name: string;
  description: string;
  /** 레퍼런스 재작성 지시문에 들어가는 브랜드 관점 한 줄. 없으면 description을 쓴다. */
  referenceAngle?: string;
  defaultTopics: string[];
  trackFormulas: Record<ContentTrack, DomainFormulaConfig[]>;
  forbiddenCrossDomainTerms: string[];
}

export const DOMAIN_PRESETS: Record<string, DomainPresetConfig> = {
  saju_viral: {
    domainId: "saju_viral",
    name: "사주/운세/타이밍 (Saju Viral)",
    description: "친구 관찰 실화 썰, 대운 전환 신호, 에너지 밸런스 팩폭, 쿨한 쿠폰 나눔",
    referenceAngle: "사주·궁합·타이밍",
    defaultTopics: [
      "이직할 때 존버 vs 런 골든타임 판정",
      "식상(실행력) 80%인데 위계 조직 들어가서 매일 깨지는 이유",
      "10년 주기 대운 교체기(교운기)에 충동 퇴사하면 100% 물리는 원리",
      "단일 사주만 믿고 베팅했다가 망하는 이유와 5대 엔진 교차 분석",
      "돈 새어나가는 사주 오행 구멍과 재물선 방어",
      "만나면 속 갉아먹는 파멸적 궁합과 손절 타이밍",
      "착한 척하느라 속 다 곪은 사람들의 대인관계 손절선",
      "번아웃 와서 실행력 0일 때 오행 에너지 회복법",
      "결정 장애 올 때 사주 대운으로 보는 7일 행동 갈림길",
      "창업이나 사이드 프로젝트 시작하기 가장 위험한 시기",
    ],
    forbiddenCrossDomainTerms: ["MRR", "API", "B2B", "SaaS", "데모 신청", "전환율 10배", "진태양시", "32분", "1961년 표준시", "바넘 효과"],
    trackFormulas: {
      track_a: [
        {
          id: "sal_hierarchy_ego",
          name: "살 서열화 & 에고 스트로킹 (12만 뷰 검증)",
          track: "track_a",
          weight: 8,
          instruction: "사람들이 먼저 보는 것보다 먼저 봐야 할 것을 쉬운 말로 비교하고 독자의 특별한 잠재력을 자극하는 압축형(140~200자) 공유 포스트. 사주 개념은 근거로 1개까지만 쓰고 쉬운 말로 푼다. 첫 줄은 흔히 먼저 보는 것보다 먼저 봐야 할 것을 앞세우는 비교, 극단적 1줄 앵커('스님도 파계시킴'), 독자 투사. 첫 댓글은 독자가 자기 경험으로 답할 수 있는 질문 한 줄.",
          hookArchetype: "개념 서열 훅",
          forbiddenKeywords: ["사기", "상담비", "반박시 니 말", "AI한테 생년월일"],
        },
        {
          id: "career_mismatch",
          name: "식상 vs 관성 기질-조직 미스매치 팩폭",
          track: "track_a",
          weight: 5,
          instruction: "실행력/창작욕(식상)이 80%인 사람이 보수적 위계 조직(관성)에서 겪는 갈등을 '자책하지 마라, 성격 문제가 아니라 기질과 조직 설계의 미스매치다'라는 팩트로 진단하고 명쾌한 포지셔닝 판정을 준다.",
          hookArchetype: "기질 미스매치 훅",
          forbiddenKeywords: ["진태양시", "32분", "타로", "조상신", "운명론"],
        },
        {
          id: "imagination_dilemma",
          name: "상상/3지선다 딜레마 (30만 뷰 검증)",
          track: "track_a",
          weight: 4,
          instruction: "극단적인 현실적 딜레마 상황(로또, 야근, 카드값, 퇴사 고민 등)을 날것의 일상 구어로 던지고 3개 선택지를 주어 댓글로 치열하게 반응하게 만든다. 도입부는 매번 다른 일상 상황으로 시작하며 특정 어구('자, 상상해봐' 등)를 기계적으로 반복하지 않는다. 괄호 안에는 '심리적 자유' 같은 번역투 대신 '속은 시원한데 3달 뒤 카드값 오열' 같은 날것의 일상어만 쓴다.",
          hookArchetype: "상상 딜레마 훅",
          forbiddenKeywords: ["심리적 자유", "타이밍 손실 리스크", "리스크", "손익"],
        },
        {
          id: "concept_hierarchy",
          name: "개념 서열 비교 & 극단적 앵커 훅 (12만 뷰 검증)",
          track: "track_a",
          weight: 7,
          instruction: "사람들이 먼저 보는 것보다 먼저 봐야 할 것을 쉬운 말로 비교해 통념을 깨고, 사주 개념은 근거로 1개까지만 풀어서 쓰며, 극단적 1줄 앵커와 독자 투사로 140~200자 내로 압축 작성한다. 같은 비교 문장 틀을 반복하지 않는다. 본문 링크 절대 금지.",
          hookArchetype: "개념 서열 훅",
          forbiddenKeywords: ["사기", "상담비", "반박시 니 말", "AI한테 생년월일"],
        },
        {
          id: "cost_loss_punch",
          name: "손실 회피/바가지 팩폭 훅 (3.6만 뷰 검증)",
          track: "track_a",
          weight: 4,
          instruction: "'점집 가서 5만원 쓰고 타로 가서 3만원 쓸 바에 치킨이나 사 먹지 그랬어'처럼 기존 바가지 비용을 직관적으로 저격하고 현실 대안을 제시한다.",
          hookArchetype: "바가지 팩폭 훅",
          forbiddenKeywords: ["부적", "대박"],
        },
      ],
      track_b: [
        {
          id: "fact_bomb_incumbent_attack",
          name: "팩트 폭격 & 기득권 저격 (3만 뷰/유입 400명 검증)",
          track: "track_b",
          weight: 6,
          instruction: "반박 불가능한 역사/천문/법적 팩트를 던져 기존 철학관/점집의 나태함을 저격하고 검증 욕구를 유발하는 전환형 포스트. 검증 가능한 사실 하나를 골라 제시하되 매번 다른 사실을 쓰고(출생 시간 오차 소재는 전체 글의 1/8 이하), 철학관 바가지 비판으로 마무리.",
          hookArchetype: "팩트 폭격 훅",
          forbiddenKeywords: ["부적", "대박"],
        },
        {
          id: "energy_reset_cycle",
          name: "10년 대운 교운기 번아웃 리스크 판정",
          track: "track_b",
          weight: 5,
          instruction: "10년 주기 대운이 바뀌기 직전 1~2년(교운기)에 기존 판이 흔들리고 무기력증이 오는 현상을 '슬럼프가 아니라 환경 리셋 구간'으로 진단하여 홧김 퇴사나 충동 창업으로 인한 손실 회피를 안내한다.",
          hookArchetype: "대운 교운기 훅",
          forbiddenKeywords: ["진태양시", "32분", "타로", "굿", "부적"],
        },
        {
          id: "multi_engine_audit",
          name: "단일 사주 맹점 vs 5대 엔진 교차 판정",
          track: "track_b",
          weight: 4,
          instruction: "동양 사주 하나만 보고 '올해 대박' 믿고 질렀다가 망하는 이유를 서양 점성술 트랜짓(토성 직업궁 강타 등)과의 교차 검증 필요성으로 폭로하며, 비행기 계기판 1개만 보고 야간 비행하는 위험성을 경고한다.",
          hookArchetype: "교차 검증 폭로 훅",
          forbiddenKeywords: ["진태양시", "32분", "무조건 성공"],
        },
        {
          id: "talent_reality_check",
          name: "현실 재능 판정 팩폭 (2.5만 뷰 검증)",
          track: "track_b",
          weight: 5,
          instruction: "'공부 머리 vs 일 머리 사주 보면 딱 나와. 공부 머리 없는데 공시 5년은 등골 브레이커야'처럼 낭비되는 노력을 날카롭게 짚고 타고난 재능 축을 분리한다.",
          hookArchetype: "재능 판정 훅",
          forbiddenKeywords: ["위로", "괜찮아"],
        },
        {
          id: "wealth_vault_unlock",
          name: "재물/돈 창고 언락 훅 (2.3만 뷰 검증)",
          track: "track_b",
          weight: 5,
          instruction: "돈이 안 모이는 흔한 상황으로 시작해, 타고난 돈 창고(예: 진술축미)와 그 문이 열리는 타이밍을 흥미진진하게 짚는다.",
          hookArchetype: "돈 창고 훅",
          forbiddenKeywords: ["사기"],
        },
        {
          id: "destiny_partner_sign",
          name: "연애/귀인 궁합 훅 (2.3만 뷰 검증)",
          track: "track_b",
          weight: 4,
          instruction: "'절대 헤어지면 안 되는 궁합: 천을귀인 만난 궁합. 이 사람 만나고 일 잘 풀렸다면 절대 놓치지 마'처럼 귀인 만남과 연애 상극을 극단 대비한다.",
          hookArchetype: "귀인 궁합 훅",
          forbiddenKeywords: ["무조건 결혼"],
        },
      ],
      track_c: [
        {
          id: "beta_coupon_offer",
          name: "쿨한 팩폭 검증 & 베타 쿠폰",
          track: "track_c",
          weight: 4,
          instruction: "말장난 뺀 정밀 7일 결정 패킷을 소개하며 댓글 작성자에게 100% 무료 쿠폰을 선착순으로 나눠준다.",
          hookArchetype: "베타 나눔 훅",
          forbiddenKeywords: ["무료 사주 풀이 접수", "진태양시"],
        },
      ],
    },
  },

  career_decision: {
    domainId: "career_decision",
    name: "커리어/이직/퇴사 의사결정 (Career Decision)",
    description: "이직 제안의 숨은 조건, 홧김 퇴사, 버틸지 옮길지의 타이밍",
    defaultTopics: [
      "연봉 20% 인상 제안의 신기루와 번아웃",
      "면접에서 극찬받고 입사했는데 분위기가 다른 회사, 버틸지 옮길지",
      "퇴사 전 통장 잔고 6개월치보다 중요한 심리 기저",
      "이직 타이밍 3단계 자가진단 (버팀형 vs 이동형 vs 준비형)",
    ],
    forbiddenCrossDomainTerms: ["도화살", "사주팔자", "만세력", "살풀이", "신점"],
    trackFormulas: {
      track_a: [
        {
          id: "career_dilemma_poll",
          name: "커리어 갈림길 3지선다",
          track: "track_a",
          weight: 4,
          instruction: "버팀형 vs 이동형 vs 준비형 중 혼자 고르는 3단계 자가분류 프레임 제시.",
          hookArchetype: "자가진단 훅",
          forbiddenKeywords: ["사주", "운세"],
        },
      ],
      track_b: [
        {
          id: "career_data_warning",
          name: "이직 실패 데이터 경고",
          track: "track_b",
          weight: 5,
          instruction: "이직 후 6개월 내 조기 퇴사율 32%의 원인과 조직 개편기 함정 분석.",
          hookArchetype: "데이터 경고 훅",
          forbiddenKeywords: ["힐링", "힘내요"],
        },
      ],
      track_c: [
        {
          id: "career_dossier_offer",
          name: "커리어 의사결정 판정표",
          track: "track_c",
          weight: 3,
          instruction: "이직 계약서 서명 전 필수 검증 3대 리스크 판정표 안내 및 링크 연결.",
          hookArchetype: "솔루션 오퍼 훅",
          forbiddenKeywords: ["복채", "부적"],
        },
      ],
    },
  },

  saas_b2b: {
    domainId: "saas_b2b",
    name: "B2B SaaS / 생산성 도구 (B2B SaaS)",
    description: "파편화된 도구 비용, 엑셀 수작업 데이터 누수, ROI 10배 자동화",
    defaultTopics: [
      "팀원 10명이 매주 4시간씩 날리는 엑셀 수작업의 숨은 비용",
      "슬랙 알림 지옥에 빠져 본업을 놓치는 개발팀의 3가지 병목",
      "고객 이탈 신호를 사전에 감지하지 못해 발생하는 연간 5천만원 손실",
      "수작업 보고서 작성을 1클릭으로 끝내는 데이터 파이프라인",
    ],
    forbiddenCrossDomainTerms: ["사주", "점성술", "도화살", "홍염살", "대운", "신살", "타로"],
    trackFormulas: {
      track_a: [
        {
          id: "b2b_pain_poll",
          name: "업무 비효율 극단 딜레마",
          track: "track_a",
          weight: 4,
          instruction: "월요일 아침 출근하자마자 마주치는 최악의 업무 비효율 3가지 중 선택.",
          hookArchetype: "업무 고통 공감 훅",
          forbiddenKeywords: ["운명", "사주", "팔자"],
        },
      ],
      track_b: [
        {
          id: "b2b_roi_breakdown",
          name: "수작업 비용 누수 팩트폭격",
          track: "track_b",
          weight: 5,
          instruction: "도구 파편화로 발생하는 실제 인건비 손실액(연간 2,400만원) 수치 분석.",
          hookArchetype: "비용 폭로 훅",
          forbiddenKeywords: ["기운", "살"],
        },
      ],
      track_c: [
        {
          id: "b2b_demo_offer",
          name: "14일 무료 체험 & ROI 리포트",
          track: "track_c",
          weight: 3,
          instruction: "팀별 맞춤 비효율 진단 리포트 무료 신청 및 1클릭 데모 링크 연결.",
          hookArchetype: "B2B 데모 오퍼 훅",
          forbiddenKeywords: ["복채", "부적"],
        },
      ],
    },
  },

  ecommerce_d2c: {
    domainId: "ecommerce_d2c",
    name: "CosmicPath Global (Dual-Cosmic Intelligence PRD v4.0)",
    description: "동양 명리학(BaZi) ✕ 서양 천문 점성술(Astrology) 듀얼 교차 검증 마스터 도시에 ($29.99~$44.99)",
    defaultTopics: [
      "What the 2027 Fire Goat year feels like for each zodiac animal",
      "The zodiac animals that carry 'expensive energy' in Korean saju",
      "Water Day Masters: why they feel everything first",
      "The Day Master type that quietly runs every office (and burns out first)",
      "Zodiac-animal pairs that fall hard and fast, and the pairs that slowly outlast everyone",
      "2027 money luck for all 12 animals, one line each",
    ],
    forbiddenCrossDomainTerms: ["MRR", "API 엔드포인트", "SQL 쿼리", "스프린트 회고", "사주팔자", "대운", "살풀이", "신점", "복채", "부적"],
    trackFormulas: {
      track_a: [
        {
          id: "trend_correction",
          name: "Trending Zodiac Headline Correction",
          track: "track_a",
          weight: 2,
          instruction: `Take a trending zodiac headline (e.g. Fire Horse 2026, Fire Goat 2027) and correct it with what Korean saju actually says. Line 1 names what the headlines claim, line 2 contradicts it. Calm, specific, no CTA. ${globalHybridRule("trend_correction")}`,
          hookArchetype: "Headline Correction Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "real_sign_boundary",
          name: "Your Real Sign May Be Different",
          track: "track_a",
          weight: 2,
          instruction: `Show why the reader's zodiac animal or chart may be wrong: January to early February births vs ipchun (Feb 4; always spell it 'ipchun') and Lunar New Year, birth time and time zone shifts. End with one concrete self-check the reader can do right now. No CTA. ${globalHybridRule("real_sign_boundary")}`,
          hookArchetype: "Hidden Mistake Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "identity_callout",
          name: "Zodiac Animal / Day Master Identity Call-Out",
          track: "track_a",
          weight: 4,
          instruction: `Call out one Western sign or element group with one sharp, relatable behavior at work, in dating, or with money (e.g. "Scorpio suns at work: ..."). Line 2 adds what Korean saju looks at underneath it (their Day Master, the element of the day they were born), without claiming the sign decides it. No theory lecture, no CTA. ${globalHybridRule("identity_callout")}`,
          hookArchetype: "Identity Call-Out Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        // 2026-10-31: age call-outs were the best global shape (median 61 views vs ~17, n=19; this id alone 81, n=6)
        // but lived only in the legacy config.formulas, which an active campaign skips, so they stopped in October.
        // Same id as before so its post history keeps feeding the learned prior.
        {
          id: "saturn_reboot_timeline",
          name: "Age Call-Out: Saturn Return vs Luck Pillar",
          track: "track_a",
          weight: 5,
          instruction: `Name one specific age the reader is at or near (27-30 for the Saturn return, or another age the Western frame marks) and the one thing people that age feel. Then show saju reads that age through the reader's own 10-year luck pillar turn, which comes at a different age for each person. Never claim saju marks a fixed age for everyone. No theory lecture, no CTA. ${globalHybridRule("saturn_reboot_timeline")}`,
          hookArchetype: "Age Call-Out Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        // 2026-11-04 Threads benchmark (docs/research/2026-11-04-threads-saju-astrology-benchmark.md): the shapes that
        // carry English astrology Threads. "Correct the Western frame" posts barely appear there, so their weight dropped.
        {
          id: "element_bridge",
          name: "Element Bridge: Western Elements to Saju Day Masters",
          track: "track_a",
          weight: 4,
          instruction: `Readers already call themselves fire, earth, air or water signs. Bridge that to saju: name one element group and what saju says that element is like as a Day Master (the element of the day you were born). Relatable and flattering, like an element meme, not a lecture. Never claim a Western sign equals a saju element: saju has five elements (Wood, Fire, Earth, Metal, Water) and no Air. No CTA. ${globalHybridRule("element_bridge")}`,
          hookArchetype: "Element Identity Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "check_in",
          name: "Check-In Call: Animal Year or Day Master Group",
          track: "track_a",
          weight: 4,
          instruction: `Line 1 calls one group readers already use to check in, e.g. 'Scorpio suns, check in.' or 'Water signs, check in.' Then say what that group tends to carry or feel, relatable and warm, never predicting events. Do not list birth years. The last line asks readers to reply with their animal or element. ${globalHybridRule("check_in")}`,
          hookArchetype: "Check-In Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
      ],
      track_b: [
        {
          id: "sky_now",
          name: "Sky Now: Korean Solar Terms and Moon This Week",
          track: "track_b",
          weight: 4,
          instruction: `Tie the post to one upcoming moment from [Sky data] (a solar term that starts a new animal month, a full or new moon, the Ipchun year turn) and say what it means in Korean saju, validating how readers feel right now ("if this week feels heavy, that tracks"). Use only dates and names from [Sky data]; never mention retrogrades or planets. No CTA. ${globalHybridRule("sky_now")}`,
          hookArchetype: "Right-Now Sky Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "zodiac_lore",
          name: "Zodiac Lore: The Great Race and Animal Stories",
          track: "track_b",
          weight: 4,
          instruction: `Tell one widely known zodiac legend as a short story, e.g. the Great Race where the rat rode the ox and jumped ahead at the finish, and the cat, who missed the race, has chased rats ever since. Call it a legend, keep only the well-known version, and invent no details. End by tying it to people born in that animal year in one line. No CTA. ${globalHybridRule("zodiac_lore")}`,
          hookArchetype: "Legend Story Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "all_twelve_series",
          name: "All 12 Animals Series",
          track: "track_b",
          weight: 4,
          instruction: `Cover one theme (love, money, or career in the coming year) for all 12 zodiac animals, one short line each, so readers search for their own and save the post. Line 1 is the hook and hints at what they will find. ${globalHybridRule("all_twelve_series")}`,
          hookArchetype: "Find Your Animal Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "two_birthday_compatibility",
          name: "Two-Birthday Compatibility",
          track: "track_b",
          weight: 4,
          instruction: `Start from two Western signs or element groups readers already pair up (e.g. a fire sign with a water sign), then describe what Korean saju compatibility looks at for two people like that: the pull, the friction, the tell-tale moment. Close by asking the reader to send it to that person. Profile-link mention only, no URL. ${globalHybridRule("two_birthday_compatibility")}`,
          hookArchetype: "Send-It-To-Them Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
      ],
      track_c: [
        {
          id: "synastry_blueprint_offer",
          name: "25-Page Couple Synastry Blueprint Offer (Ch 6 & 7)",
          track: "track_c",
          weight: 4,
          instruction: `Present a concrete case study or checklist comparing a surface-level dating dilemma with the Compatibility Decision Note on cosmicpath.app ($7.99, Stripe checkout). Honest, resigned, zero-hype recommendation. ${globalHybridRule("synastry_blueprint_offer")}`,
          hookArchetype: "Couple Synastry Offer Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
        {
          id: "d2c_etsy_offer",
          name: "15-20 Page Master Dossier Decision Offer (Ch 2, 4, 5, 8)",
          track: "track_c",
          weight: 3,
          instruction: `Present a high-stakes life decision dilemma (career pivot, wealth defense, relational timing) solved by the 15-page Master Dossier PDF on cosmicpath.app ($14.99, Stripe checkout). Direct soft CTA. ${globalHybridRule("d2c_etsy_offer")}`,
          hookArchetype: "Master Dossier Offer Hook",
          forbiddenKeywords: GLOBAL_FORBIDDEN_KEYWORDS,
        },
      ],
    },
  },

  product_growth: {
    domainId: "product_growth",
    name: "제품 성장 / 인디 해커 도구 (Product-Led Growth)",
    description: "업무 병목 제거, 수작업 자동화 전후 비교, 셀프서브 가입 유도",
    defaultTopics: [
      "매주 반복되는 데이터 정리로 날아가는 5시간의 숨은 비용",
      "복잡한 도구 대신 1클릭으로 문제를 끝내는 최소 실행 워크플로우",
      "수작업으로 처리하다 놓치는 고객 요청과 이탈 방지법",
      "혼자 일하는 메이커가 겪는 반복 업무 자동화 체크리스트",
    ],
    forbiddenCrossDomainTerms: ["사주", "점성술", "도화살", "홍염살", "대운", "신살", "타로", "복채", "부적"],
    trackFormulas: {
      track_a: [
        {
          id: "workflow_bottleneck_dilemma",
          name: "반복 업무 병목 딜레마",
          track: "track_a",
          weight: 4,
          instruction: "하루 일과 중 가장 시간 아까운 반복 작업 3가지 중 선택하게 하여 격한 공감 유도.",
          hookArchetype: "업무 병목 공감 훅",
          forbiddenKeywords: ["사주", "운명"],
        },
      ],
      track_b: [
        {
          id: "before_after_roi",
          name: "도구 도입 전후 시간 ROI 비교",
          track: "track_b",
          weight: 5,
          instruction: "수작업 30분 걸리던 작업을 10초 만에 끝내는 구체적 화면/절차 전후 비교.",
          hookArchetype: "전후 비교 훅",
          forbiddenKeywords: ["기운", "운세"],
        },
      ],
      track_c: [
        {
          id: "self_serve_offer",
          name: "셀프서브 무료 체험 / 스타터 킷 오퍼",
          track: "track_c",
          weight: 4,
          instruction: "카드 등록 없이 즉시 써볼 수 있는 무료 스타터 킷 또는 테스트 링크 안내.",
          hookArchetype: "셀프서브 오퍼 훅",
          forbiddenKeywords: ["복채", "부적"],
        },
      ],
    },
  },
};

export function getDomainPreset(domainOrQualityProfile?: string): DomainPresetConfig {
  // A missing or unknown profile gets the generic product preset; saju is only ever chosen explicitly.
  if (!domainOrQualityProfile) return DOMAIN_PRESETS.product_growth;
  if (DOMAIN_PRESETS[domainOrQualityProfile]) return DOMAIN_PRESETS[domainOrQualityProfile];
  if (domainOrQualityProfile.includes("product")) {
    return DOMAIN_PRESETS.product_growth;
  }
  if (domainOrQualityProfile.includes("saas")) {
    return DOMAIN_PRESETS.saas_b2b;
  }
  if (domainOrQualityProfile.includes("career")) {
    return DOMAIN_PRESETS.career_decision;
  }
  if (domainOrQualityProfile.includes("etsy") || domainOrQualityProfile.includes("commerce")) {
    return DOMAIN_PRESETS.ecommerce_d2c;
  }
  return DOMAIN_PRESETS.product_growth;
}

// The year-boundary claim belongs to one formula. On 2026-10-15 three formulas in one parallel batch
// all wrote it, and siblings in a batch can't see each other, so ownership is checked per formula.
const YEAR_BOUNDARY_OWNER = "real_sign_boundary";
const YEAR_BOUNDARY_PATTERN = /\b(?:ip[\s-]?chun|li[\s-]?chun|feb(?:ruary)?\.?\s+4(?:th)?|born in (?:january|early february)|before lunar new year)\b/i;

export function findBorrowedYearBoundaryClaim(formulaId: string, post: string): string | null {
  // New Year season modes are built on the Lichun boundary (ny_ipchun, ny_monthly), so they co-own the angle.
  // sky_now names the Ipchun year turn as a date from the calendar table, not as the birthday-boundary angle.
  if (formulaId === YEAR_BOUNDARY_OWNER || formulaId === "sky_now" || isNewYearModeId(formulaId) || !YEAR_BOUNDARY_PATTERN.test(post)) return null;
  return `Off-formula claim: the ipchun year-boundary angle belongs to ${YEAR_BOUNDARY_OWNER}. Write what the ${formulaId} formula asks for, without ipchun or January/February birthdays.`;
}

export const ZODIAC_ANIMAL_PATTERNS = [/\brats?\b/i, /\box(?:en)?\b/i, /\btigers?\b/i, /\brabbits?\b/i, /\bdragons?\b/i, /\bsnakes?\b/i, /\bhorses?\b/i, /\b(?:goat|sheep|ram)s?\b/i, /\bmonkeys?\b/i, /\b(?:rooster|chicken)s?\b/i, /\bdogs?\b/i, /\b(?:pig|boar)s?\b/i];
// ponytail: 10 of 12 tolerates a missed or renamed animal; tighten to 12 if drafts start dropping lines.
const MIN_ANIMALS_NAMED = 10;
const AB_OPTION_LINE = /^\s*[AB]\)\s/m;
const BENCHMARK_GLOBAL_FORMULAS: ReadonlySet<string> = new Set(["element_bridge", "check_in", "sky_now", "zodiac_lore"]);
const ENGLISH_DATE_PATTERN = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\bfull moon\b|\bnew moon\b|\bipchun\b|\bipdong\b/i;

/** Minimal shape check for formulas whose shape differs from the shared A/B post. */
export function findFormulaShapeViolation(formulaId: string, post: string): string | null {
  if (!ENGLISH_FORMULA_SHAPES[formulaId]) return null;
  if (AB_OPTION_LINE.test(post)) return `Off-shape: ${formulaId} does not end with 'A) ' / 'B) ' options. ${englishShapeRule(formulaId)}`;
  if (formulaId === "check_in" && !/check[\s-]?in/i.test(post.split("\n")[0] ?? "")) {
    return `Off-shape: check_in line 1 must call a group to check in. ${englishShapeRule(formulaId)}`;
  }
  if (formulaId === "sky_now" && !ENGLISH_DATE_PATTERN.test(post.split("\n").slice(0, 3).join("\n"))) {
    return `Off-shape: sky_now must name one date from [Sky data] in its opening lines. ${englishShapeRule(formulaId)}`;
  }
  if (BENCHMARK_GLOBAL_FORMULAS.has(formulaId)) return null;
  if (formulaId === "all_twelve_series") {
    const named = ZODIAC_ANIMAL_PATTERNS.filter((pattern) => pattern.test(post)).length;
    return named >= MIN_ANIMALS_NAMED ? null : `Off-shape: all_twelve_series named ${named} of 12 animals. ${englishShapeRule(formulaId)}`;
  }
  return /\b(?:send|forward)\s+(?:this|it)\b/i.test(post) ? null : `Off-shape: ${formulaId} must close by asking the reader to send this to that person.`;
}

// One romanization for 입춘 on the English account (Korean RR, not the Chinese "lichun").
export function normalizeIpchunSpelling(text: string): string {
  return text.replace(/\bli[\s-]?chun\b/gi, (match) => (match[0] === "L" ? "Ipchun" : "ipchun"));
}
