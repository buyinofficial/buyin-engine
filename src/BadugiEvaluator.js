/**
 * [BADUGI_0_10_96] 바둑이 족보 — 카드 4장 중 무늬도 숫자도 겹치지 않는 가장 많은 장수, 장수가 같으면 낮은 패가 이긴다.
 *
 *   · A 는 1(가장 낮음), K 는 13. 스트레이트·플러시 개념 없음.
 *   · 4장 = 메이드(바둑이), 3장 = 베이스, 2장 = 투베이스, 1장 = 노베이스. 장수가 많으면 무조건 이긴다.
 *   · 같은 장수 — 가장 높은 카드부터 차례로 비교해 낮은 쪽이 이긴다(7-5-3-A 가 7-5-4-A 를 이긴다). 끝까지 같으면 비긴다(무늬 순서 없음).
 *   · 이름: 골프 A-2-3-4 · 세컨드 A-2-3-5 · 써드 A-2-4-5 · 그 밖의 메이드는 가장 높은 카드(「7 메이드」).
 *
 * 순수 함수다 — 판 기록만으로 verify 가 같은 결과를 다시 계산한다. 4장의 부분집합 15개를 모두 본다(빠뜨림 없음).
 * score 는 클수록 강하다(HandEvaluator.determineWinners 와 같은 방향): 장수 × 16^4 + Σ (14 − 숫자_i) × 16^(3−i), 숫자는 높은 것부터.
 */

const RANK = { A: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, T: 10, J: 11, Q: 12, K: 13 };
const NAME = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K'];

function parse(card) {
    const s = String(card || '');
    const r = RANK[s[0]];
    if (!r || !'shdc'.includes(s[1]) || s.length !== 2) throw new Error(`bad card ${s}`);
    return { card: s, rank: r, suit: s[1] };
}

/** 같은 장수끼리 비교 — 높은 숫자부터, 낮은 쪽이 좋다. a 가 좋으면 양수 */
function cmpDesc(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i];
    return 0;
}

/**
 * @param {string[]} cards  카드 4장(또는 그 이하)
 * @returns {{count:number, ranks:number[], bestCards:string[], score:number, rankName:string, description:string}}
 */
function evaluate(cards) {
    const list = (cards || []).map(parse);
    if (!list.length) throw new Error('no cards');
    let best = null;
    for (let m = 1; m < (1 << list.length); m++) {
        const pick = list.filter((_c, i) => (m >> i) & 1);
        if (new Set(pick.map((c) => c.suit)).size !== pick.length || new Set(pick.map((c) => c.rank)).size !== pick.length) continue;
        const ranks = pick.map((c) => c.rank).sort((a, b) => b - a);
        if (!best || pick.length > best.pick.length || (pick.length === best.pick.length && cmpDesc(ranks, best.ranks) > 0)) best = { pick, ranks };
    }
    const count = best.pick.length;
    let score = count * 16 ** 4;
    best.ranks.forEach((r, i) => { score += (14 - r) * 16 ** (3 - i); });
    const asc = [...best.ranks].reverse();
    const key = asc.join('-');
    const rankName = count === 4 ? (key === '1-2-3-4' ? 'golf' : key === '1-2-3-5' ? 'second' : key === '1-2-4-5' ? 'third' : 'made')
        : count === 3 ? 'base' : count === 2 ? 'twobase' : 'nobase';
    const word = { golf: 'Golf', second: 'Second', third: 'Third', made: 'Made', base: 'Base', twobase: 'Two-base', nobase: 'No-base' }[rankName];
    return {
        count,
        ranks: best.ranks,
        bestCards: best.pick.sort((a, b) => a.rank - b.rank).map((c) => c.card),
        score,
        rankName,
        description: `${word} ${best.ranks.map((r) => NAME[r]).join('-')}`,
    };
}

/** [{seat, holeCards}] 중 가장 좋은 패(비기면 여럿) — HandEvaluator.determineWinners 와 같은 모양 */
function determineWinners(players) {
    const ev = players.map((p) => ({ ...p, handResult: evaluate(p.holeCards) }));
    const max = Math.max(...ev.map((p) => p.handResult.score));
    return ev.filter((p) => p.handResult.score === max);
}

module.exports = { evaluate, determineWinners };
