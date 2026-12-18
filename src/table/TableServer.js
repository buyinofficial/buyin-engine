/**
 * 테이블 서버 — TEE 안에서 게임 진행 전부를 맡는다. 운영 게임서버를 거치지 않는다.
 *
 *   회원 ──좌석표(콘솔 서명)──▶ join ──▶ 좌석·토큰
 *   회원 ◀──이벤트(SSE)── 판 시작·내 홀카드 봉투·차례·액션·보드·결과      (카드는 TEE → 회원 직접)
 *   회원 ──명령(POST)──▶ 키 등록·무작위 값·액션(회원 서명)·자리 비움·일어나기
 *   콘솔 ◀── 정산서(엔진 서명, 금액만) · 판 기록(판이 끝난 뒤)                  (outbox)
 *
 * 차례·타이머·딜러 버튼·블라인드 위치를 여기서 정하고, 덱·카드·베팅 규칙·팟·결과는 엔진(Engine/HandCore)이 정한다.
 * 판은 strictOrder 로 시작한다 — 차례가 아닌 좌석의 액션은 엔진이 거절하고, 판 기록·verify 에도 그 규칙이 남는다.
 *
 * [REBUY_0_10_1] 올인으로 칩이 0 이 되면 종전처럼 바로 정산한다(정산서 cashOut 0) — 다만 자리는 HOLD_MS 동안 그 회원 몫으로
 *   잡아 둔다(「올인」 표시, 판에는 들지 않고 다른 회원이 앉지 못한다. 팁도 받지 않는다 — 이미 정산한 자리다).
 *   「바이인 신청」(rebuy 명령)은 모두에게 말풍선만 띄운다. 신청·방장 승인·잔액 잠금·좌석표는 처음 앉을 때와 같은 길이다
 *   (화면이 로비의 바이인 신청으로 간다) — 같은 회원의 새 좌석표가 오면 잡아 둔 그 자리에 앉히고 「바이인 완료」를 한 판 동안 보인다.
 *   칩을 넣는 다른 길은 없다: 칩은 언제나 좌석표(콘솔 서명, 한 번만)로만 들어온다. 잡아 둔 시간이 지나거나 나가면 자리를 비운다(정산은 이미 했다).
 */

const crypto = require('crypto');
const C = require('../crypto');
const { verifyTicket, verifyKick, verifyBombTest, verifyStopNext, verifyRoomTime, verifyStakes, verifySize, verifyAvatar, TicketError } = require('./ticket');
const { opening } = require('../cards');

const START_DELAY_MS = 3000;       // 판과 판 사이
// [AUTO_START_0_10_100] 대기실에서 이만큼 이상 준비하면 나머지가 준비하지 않아도 AUTO_START_MS 뒤 시작(사용자 요청 12-07 —
//   게임 시간이 끝나고 몇 명이 준비를 누르지 않아 다음 게임이 시작되지 않았다). 준비하지 않은 자리도 판에 든다 —
//   차례에 아무것도 안 하면 시간 초과(체크/폴드) → TIMEOUT_AWAY 번이면 자리 비움 → AWAY_MS 안에 안 돌아오면 정산하고 나간다
const AUTO_START_READY = 6;
const AUTO_START_MS = 30 * 1000;
const RESULT_PAUSE_MS = 4000;      // 결과를 보여 주는 시간
const PICK_SEAT_MS = 90 * 1000;    // [SEAT_CHOOSE_0_10_26] 자리를 고르지 않으면 지금 자리로

/**
 * [SHOWDOWN_SEQ_0_10_4] 쇼다운 연출 시간 — 화면(app.js showdownPlan)이 카드를 한 자리씩 여는 데 쓰는 시간만큼 다음 판을 늦춘다.
 *   보통 쇼다운: 0.5초 뒤 0.4초 간격으로 한 자리씩(마지막 승자는 0.8초 더) → 뒤집기 0.6초 → 0.7초 뒤 승자·칩
 *   올인 런아웃: SHOWDOWN 1.6초 → 홀카드 0.4초 간격 → 뒤집기 0.6초 → 보드 플랍 2.4초·턴 2.8초·리버 2.6초(0.10.7, 긴장감) → 0.7초 뒤 승자·칩
 *   연출일 뿐 — 카드·칩·결과와 무관하다(결과는 이미 정해져 보낸 뒤다).
 */
/** [RUNOUT_TENSION_0_10_7] 런아웃 보드 단계 시간(ms) — 플랍→턴 2400, 턴→리버 2800, 리버 연출 2600. 화면 app.js RUNOUT 과 같은 값 */
const RUNOUT_STAGE_MS = [2400, 2800, 2600];
function runoutBoardMs(stages) {
    const k = Math.max(0, Math.min(3, Number(stages) || 0));
    return RUNOUT_STAGE_MS.slice(3 - k).reduce((a, b) => a + b, 0);
}
const SD_LOOK_MS = 1000;   // [SD_LOOK_0_10_52] 쇼다운 판 결과를 1초 더 보여 준다
function showdownMs(n, runoutStages) {
    if (!(n > 0)) return 0;
    if (runoutStages !== null) return 1600 + (n - 1) * 400 + 600 + runoutBoardMs(runoutStages) + 700;
    return 500 + (n - 1) * 400 + (n > 1 ? 800 : 0) + 600 + 700;
}
const EMPTY_ROOM_MS = 10 * 60 * 1000;
/**
 * [READY_SESSION_0_10_6] 준비 게이트 · 게임 시간
 *   - 판은 바로 시작하지 않는다 — 앉은 회원(칩이 있는 자리)이 2명 이상이고 모두 「준비 완료」를 눌러야 첫 판이 시작된다.
 *   - 방 게임 시간(좌석표 room.sessionMin 분)은 첫 판 때부터 잰다. 끝나기 FINAL_WARN_MS 전에 「마지막 3판」을 미리 알리고,
 *     시간이 다 되면 그때 치던 판은 마저 치고 SESSION_FINAL_HANDS 판을 더 친 뒤 준비 게이트로 돌아간다(정산·퇴장 없음, 칩 그대로).
 *   - 판을 칠 사람이 2명 아래로 줄어도 준비 게이트로 돌아간다(새로 온 사람과 바로 시작하지 않게). 게임 시간은 그대로 흐른다.
 *   연출·진행 순서일 뿐 — 카드·칩·베팅 규칙·결과와 무관하고, 운영 서버가 대신 「준비」를 누를 길도 없다(좌석 토큰 명령).
 */
const SESSION_FINAL_HANDS = 3;
const FINAL_WARN_MS = 3 * 60 * 1000;
// [BOMB_POT_0_10_31] 붐팟 투표 — 끝나기 5분 전에 연다(상관없음·찬성·반대), 시간이 끝나는 순간 센다: 찬성 > 반대 면 마지막 3판을 붐팟으로.
//   상관없음·투표 안 함은 기권, 같으면 붐팟 아님. 붐팟 = 모두 10BB 앤티 · 프리플랍 베팅 없이 플랍부터(엔진 HandCore bomb)
const BOMB_VOTE_MS = 5 * 60 * 1000;
const BOMB_ANTE_BB = 10;
const BOMB_FLOP_DELAY_MS = 5500;   // 붐팟 판 — 카드를 나눈 뒤 BOMB POT 연출을 보이고 플랍. [BOMB_VFX_FLOP_0_10_42] 3.2초 → 5.5초: 붐팟 영상(4초)이 끝난 뒤 플랍이 깔리게(운영 요청 11-27)
const BOMB_VOTES = ['any', 'yes', 'no'];
const DISCONNECT_GRACE_MS = 5 * 60 * 1000;   // [AWAY_5MIN_0_10_11] 60초 → 5분 — 휴대폰에서 다른 앱·탭을 쓰다 돌아와도 자리가 남게(운영 요청 11-16). 끊긴 동안 차례는 체크/폴드, 횟수에 안 넣음
const HOLD_MS = 10 * 60 * 1000;         // [REBUY_0_10_1] 칩 0 좌석을 그 회원 몫으로 잡아 두는 시간(그 사이 바이인 신청·방장 승인)
const OWE_REASONS = new Set(['left', 'disconnected', 'away']);   // [REJOIN_SAME_0_10_36] 스스로 일어난 것 — 강퇴(kicked)·테이블 닫힘(table-*)·새 세션(replaced·auth-changed)은 빼고
const AWAY_MS = 10 * 60 * 1000;          // [AWAY_0_10_16] 자리 비움이 이만큼 이어지면 나가기(정산)
const TIMEOUT_AWAY = 2;                 // [TIMEOUT_AWAY_0_10_69] 연속 시간 초과(시간이 다 돼 폴드·체크)가 이만큼이면 자리 비움 → AWAY_MS 안에 안 돌아오면 나가기(운영 11-28).
                                        //   종전 [TIMEOUT_KICK5_0_10_11] 연속 5번이면 바로 탈락
const TIME_BANK_START = 6;              // 타임뱅크 — 앉을 때 장수, 한 차례에 1장, 쓰면 +TIME_BANK_MS. [TB6_0_10_74] 3 → 6장(운영 요청 11-28 — 차례 시간을 15초로 줄인 대신)
const TIME_BANK_MS = 20 * 1000;
const EMOTES = ['angry', 'sad', 'win', 'taunt', 'thanks', 'chill', 'sleepy', 'clap'];
const EMOTE_GAP_MS = 1500;
const CHAT_MAX = 200;                   // 채팅 — 0.4초 간격 + 5초에 5개, 200자. 저장·로그 없이 같은 방에만 전달
const CHAT_GAP_MS = 400;
const CHAT_WINDOW_MS = 5000;
const CHAT_PER_WINDOW = 5;
const TIP_TYPES = ['flower', 'kiss', 'confetti', 'cigarette', 'champagne'];   // 팁 — 이전 게임과 같다: 금액은 종류와 무관하게 그 방 BB 1개,
// [TIP_FREE_0_10_88] 팁은 판 어느 때나(프리플랍~리버·판 사이), 횟수 제한 없이(운영 요청 12-03 — 종전 [TIP_TURN_0_10_11] 턴까지·3초 간격).
//   판에 든 동안 보낸 팁은 판이 끝난 뒤 옮기고(모자라면 취소), 판이 없으면 바로 옮긴다. 간격은 두 번 눌림만 막는다
const TIP_COOLDOWN_MS = 500;
/** 「레이즈 중」 알림 최소 간격 */
const RAISING_GAP_MS = 300;
/** [RAISE_TIME_0_10_9] 레이즈 바를 처음 잡으면 차례 시간 + — 원본 게임(한 차례에 한 번, 모든 자리 같은 규칙). 칩·카드와 무관 */
const RAISE_ADD_MS = 10 * 1000;
const MAX_WATCHERS = 3;                  // [WATCH_0_10_20] 한 방 관전자(방장) 상한 — 한 방 방장은 최대 3명
const MAX_GUESTS = 20;                   // [GUEST_WATCH_0_10_27] 한 방 관전 회원(보기만) 상한 — 방장 관전 자리와 따로 센다
const WATCH_GONE_MS = 2 * 60 * 1000;     // 관전 화면 연결이 모두 끊긴 뒤 이 시간이 지나면 관전 토큰을 지운다
const WASH_NUM = 2, WASH_DEN = 3;          // [WASH_0_10_94] 워싱 — 칩의 2/3(66%, 300만 → 200만)
const SNG_GONE_TURN_MS = 5000;           // [SNG_0_10_92] 싯앤고 — 화면이 끊긴 자리 차례는 5초만 기다린다(자리 비움이 없어 블라인드·체크/폴드로 계속 돈다)
const SNG_READY_GRACE_MS = 3 * 60 * 1000;   // [SNG_READY_0_10_104] 시작 시각이 지나도 안 들어온 사람을 기다리는 시간 — 그 뒤엔 들어온 사람끼리
const SNG_CLOSE_MS = 15 * 1000;          // [SNG_0_10_92] 우승 연출을 보여 준 뒤 테이블을 닫는다
const SNG_NO_START_MS = 10 * 60 * 1000;  // [SNG_0_10_92] 시작 시각이 지나도 2명이 안 모이면 이만큼 뒤 취소(결과 cancelled)
const MAX_CLIENTS_PER_SEAT = 3;          // 한 좌석에 붙는 이벤트 연결 상한(탭 여러 개 정도)   // 연결이 끊긴 뒤 이 시간 안에 다시 붙지 않으면 탈락(배포 설정 TEE_DISCONNECT_GRACE_MS)

class TableError extends Error {
    constructor(code, msg) { super(msg); this.code = code; }
}

const round3 = (n) => Math.round(n * 1000) / 1000;

class TableServer {
    /**
     * @param {object} o
     * @param {Engine} o.engine
     * @param {RecordStore|null} o.store   좌석·정산 사건을 TEE 디스크 사슬에 남긴다(재시작 복구)
     * @param {KeyObject} o.consoleKey      좌석표 서명 확인용 콘솔 공개키
     * @param {function} o.outbox           (kind, payload) — 콘솔로 보낼 것 (정산서·판 기록)
     * @param {object} [o.clock]            시험용 { now, setTimeout, clearTimeout }
     */
    constructor(o) {
        this.engine = o.engine;
        this.store = o.store || null;
        this.consoleKey = o.consoleKey;
        this.outbox = o.outbox || (() => {});
        this.clock = o.clock || { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
        this.rooms = new Map();          // roomId → room
        this.tokens = new Map();         // token → { room, seat }
        this.usedTickets = new Set();
        this.liveSessions = new Set();   // sessionId — 같은 세션 두 번 앉기 금지
        // [REJOIN_SAME_0_10_36] 게임 시간 중에 칩을 들고 나간 회원 — `${roomId}|${odcId}` → { chips, until }.
        //   그 게임 시간이 끝나기 전에 다시 앉으려면 나갈 때 칩 이상을 가지고 와야 한다(칩을 빼 두고 적게 들어오기 막음, 운영 요청 11-27)
        this.owed = new Map();
        this.disconnectGraceMs = Number(o.disconnectGraceMs) > 0 ? Number(o.disconnectGraceMs) : DISCONNECT_GRACE_MS;
        if (this.store) this._recover();
    }

    // ------------------------------------------------------------ 재시작 복구

    /**
     * 사슬을 읽어 쓴 좌석표를 다시 못 쓰게 하고, 정산서 없이 끝난 좌석(엔진 재시작)을 마지막으로 끝난 판의 스택으로 정산한다.
     * 재시작 때 진행 중이던 판은 기록이 없다 — 그 판에 건 칩은 판 전 스택으로 돌아간다.
     */
    _recover() {
        const open = new Map();      // sessionId → { seat-in 줄, 마지막 스택, 레이크, 판 수 }
        const active = new Map();    // tableId|odcId → sessionId (지금 앉아 있는 세션)
        for (const e of this.store.range(0, Number.MAX_SAFE_INTEGER)) {
            if (e.kind === 'player-bind') continue;   // 0.5.5 의 회원 키 고정 기록 — 더 쓰지 않는다
            if (e.kind === 'seat-in') {
                this.usedTickets.add(e.tid);
                open.set(e.sessionId, { e, stack: e.buyIn, rake: 0, hands: 0, pend: new Map() });
                active.set(e.tableId + '|' + e.odcId, e.sessionId);
            } else if (e.kind === 'settle') {
                const x = open.get(e.note.sessionId);
                if (x) active.delete(x.e.tableId + '|' + x.e.odcId);
                open.delete(e.note.sessionId);
            } else if (e.kind === 'topup-ask') {   // [TOPUP_0_10_30] 받은 추가 바이인 — 아직 칩에 안 들어갔다
                this.usedTickets.add(e.tid);
                const x = open.get(e.sessionId);
                if (x) x.pend.set(e.tid, e);
            } else if (e.kind === 'topup') {        // 판이 끝나 칩에 들어갔다
                const x = open.get(e.sessionId);
                if (x && x.pend.has(e.tid)) { x.pend.delete(e.tid); x.stack = round3(x.stack + e.amount); }
            } else if (e.kind === 'wash' && e.note) {   // [WASH_0_10_94] 판 사이에 뺀 칩 — 이미 엔진 서명 정산서로 나갔다
                const x = open.get(e.note.sessionId);
                if (x) x.stack = round3(x.stack - e.note.amount);
            } else if (e.kind === 'tip') {
                const a = open.get(e.fromSession), b = open.get(e.toSession);
                if (e.house) { if (a) a.stack = round3(a.stack - e.amount); }   // [TIP_HOUSE_0_10_12] 본사 팁 — 보낸 사람만
                else if (a && b) { a.stack = round3(a.stack - e.amount); b.stack = round3(b.stack + e.amount); }
            } else if (e.kind === 'hand' && e.record) {
                const r = e.record;
                for (const st of r.seats || []) {
                    const x = open.get(active.get(r.tableId + '|' + st.odcId));
                    if (!x) continue;
                    x.stack = r.stacksEnd[st.seat]; x.hands += 1;
                    const fee = ((r.result && r.result.rake && r.result.rake.perSeat) || []).find((f) => f.seat === st.seat);
                    if (fee) x.rake = round3(x.rake + fee.fee);
                }
            }
        }
        // 정산서 없이 끝난 좌석 — 엔진이 다시 떴다. 마지막으로 끝난 판의 스택으로 정산한다(그때 진행 중이던 판은 기록이 없어 무효)
        for (const [sessionId, x] of open) {
            const e = x.e;
            // [TOPUP_0_10_30] 받았지만 칩에 들어가기 전에 엔진이 멈춘 추가 바이인 — 넣은 것으로 적고 함께 정산(돈은 이미 콘솔이 뺐다)
            for (const [tid, a] of x.pend) {
                this.store.appendEvent('topup', { tid, roomId: a.roomId, tableId: a.tableId, sessionId, odcId: a.odcId, amount: a.amount, currency: a.currency || '', reason: 'engine-restart' });
                x.stack = round3(x.stack + a.amount);
            }
            this._settle({ roomId: e.roomId, tid: e.tid, sessionId, odcId: e.odcId, buyIn: e.buyIn, currency: e.currency || '',
                cashOut: x.stack, rakePaid: x.rake, hands: x.hands, reason: 'engine-restart', ...(e.mode === 'sng' ? { mode: 'sng' } : {}) });   // [SNG_0_10_92] 싯앤고 칩은 돈이 아니다 — 콘솔은 돈을 움직이지 않는다
        }
    }

    // ------------------------------------------------------------ 입장

    join(ticketStr, auth) {
        const t = verifyTicket(ticketStr, this.consoleKey, this.clock.now());
        if (this.usedTickets.has(t.tid)) throw new TableError('ticket', 'ticket already used');
        if (t.watch) return this._joinWatch(t);   // [WATCH_0_10_20] 관전(방장) — 자리·칩 없음
        if (t.topup) return this._topup(t, auth);   // [TOPUP_0_10_30] 게임 중 추가 바이인 — 같은 세션에 칩을 더한다
        if (this.liveSessions.has(t.player.sessionId)) throw new TableError('ticket', 'session already seated');
        let room = this.rooms.get(t.room.id);
        if (!room) room = this._openRoom(t.room);
        else if (!sameRules(room.rules, t.room)) throw new TableError('rules', 'ticket rules differ from the table');
        if (room.closing) throw new TableError('closed', 'table is closing');
        this._paidMerge(room, t.room);   // [ROOM_TIME_0_10_147]
        if (room.rules.mode === 'sng') return this._sngJoin(room, t, auth);   // [SNG_0_10_92]
        // 같은 회원이 이미 앉아 있다 — 본인 키로 서명한 새 세션이면 기존 자리를 탈락시킨다(정산 뒤 다시 앉는다). 다른 키면 기존 자리에 아무 일도 없다
        const existing = room.seats.find((x) => x && x.odcId === t.player.odcId);
        // [REBUY_0_10_1] 칩 0 으로 정산하고 잡아 둔 자기 자리 — 새 좌석표(새 바이인)로 그 자리에 다시 앉는다
        let back = -1, prevBi = 0, prevBiAmt = 0;
        if (existing && existing.held) { back = existing.seat; prevBi = existing.bi || 0; prevBiAmt = existing.biAmt || 0; this._release(room, existing, 'rebuy'); }
        else if (existing) {
            if (this._signedBy(t, auth, existing.boundFp)) {
                this._leave(room, existing, 'replaced');
                throw new TableError('replaced', 'previous session closed — join again after it is settled');
            }
            throw new TableError('seat', 'player already at this table');
        }
        // [REJOIN_SAME_0_10_36] 게임 시간 중에 나갔다 다시 오면 나갈 때 칩 이상으로만 앉는다(재바이인으로 잡아 둔 자기 자리는 칩 0 이라 해당 없음)
        const oweKey = room.id + '|' + t.player.odcId, owe = this.owed.get(oweKey);
        if (owe && back < 0) {
            if (owe.until > this.clock.now() && t.buyIn + 1e-9 < owe.chips) throw new TableError('owed', `rejoin this game with at least ${owe.chips} (chips at leave)`);
            this.owed.delete(oweKey);
        }
        // [SEAT_PICK_0_10_25] 잡아 둔 자기 자리(재바이인) → 좌석표가 정한 자리(비어 있으면) → 첫 빈자리
        // [ROOM_SIZE_0_10_89] 좌석표의 자리는 테이블 인원 안에서만(인원을 바꾼 뒤 옛 배치로 고른 자리일 수 있다) · 줄이기를 기다리는 중이면 새 인원까지만 앉는다
        if (back < 0 && room.sizeNext && room.sizeNext < room.rules.maxPlayers && room.seats.filter(Boolean).length >= room.sizeNext) throw new TableError('full', 'table is full');
        const seat = back >= 0 ? back : (t.seat >= 0 && t.seat < room.rules.maxPlayers && !room.seats[t.seat] ? t.seat : room.seats.findIndex((s) => !s));
        if (seat < 0) throw new TableError('full', 'table is full');
        // 입장 서명(선택) — 이 브라우저의 서명 키. 같은 회원의 새 세션 판단과 '앉은 뒤 키가 바뀌면 탈락'의 기준이 된다
        let joinFp = null;
        try { const a = auth || {}; const fp = C.fingerprint(a.sig); if (C.verify(C.importPublicJwk(a.sig), C.msgJoin(t.tid, fp), a.proof)) joinFp = fp; } catch (_e) { /* 서명 없이 앉아도 된다 */ }

        // [BUYIN_UNITS_0_10_4] 화면 표시용 바이인 개수 — 이 좌석표가 1바이인(room.unit)의 몇 배인가, 이 자리에서 지금까지 합계(재바이인이면 더한다).
        //   좌석표에 이미 공개된 금액을 나눈 값일 뿐 — 칩·정산·판에는 쓰지 않는다. 1바이인이 없는 방은 0
        const unit = t.room.unit || 0;
        // [ROOM_HIST_0_10_69] 들고 온 칩(carry)은 새 바이인이 아니다 — 개수·금액은 새로 넣은 몫만, 지난 기록(hist)은 콘솔 장부에서 이어 받는다
        const fresh = round3(t.buyIn - (t.carry || 0));
        const biNew = unit > 0 && fresh > 0 ? Math.max(1, Math.round(fresh / unit)) : 0;
        if (t.hist) { prevBi = t.hist.bi; prevBiAmt = t.hist.amt; }
        const token = crypto.randomBytes(24).toString('base64url');
        const s = {
            seat, token, tid: t.tid, sessionId: t.player.sessionId, odcId: t.player.odcId,
            nickname: t.player.nickname, avatar: t.player.avatar, country: t.player.country || '', buyIn: t.buyIn, currency: t.currency, display: t.display,   // [IP_FLAG_0_10_44] · [VIEW_CUR_BACK_0_10_111] 0.10.44 에서 주석에 묻혀 빠졌던 화면 통화 정보를 되살림(설정 「통화」·칩 그림 환산)
            ...(t.player.rakePct !== undefined ? { rakePct: t.player.rakePct } : {}),   // [SEAT_RAKE_0_10_109] 이 회원의 레이크 %(파트너사이트 규정)
            stack: t.buyIn, rakePaid: 0, hands: 0, keys: false, sitout: false, timeouts: 0, leaving: false, boundFp: joinFp,
            rebuy: back >= 0 ? 'done' : null, held: false, unit, bi: prevBi + biNew, biNew, biAmt: round3(prevBiAmt + fresh), seatIn: t.buyIn, netBase: t.hist ? t.hist.net : null,   // [PROFILE_STATS_0_10_11] 이 자리에 들어온 바이인 금액 합계(표시용)
            // [REBUY_0_10_1] rebuy: null | 'asked'(말풍선) | 'done'(돌아옴, 한 판)
            timeBank: TIME_BANK_START, emoteAt: 0, chatRate: { last: 0, start: 0, n: 0 }, sigJwk: null, tipN: 0, tipAt: 0, tips: [], raisingAt: 0, darkNext: false,
            clients: new Set(), joinedAt: this.clock.now(), ready: false,   // [READY_SESSION_0_10_6]
            choosing: !!t.pick && back < 0,   // [SEAT_CHOOSE_0_10_26] 자리를 고르는 중(잡아 둔 자기 자리로 돌아오면 고르지 않는다)
            pickable: !!t.pick && back < 0, dealt: false,   // [SEAT_REPICK_0_10_26] 첫 판 전에는 대기실에서 자리를 다시 고를 수 있다
        };
        // 좌석표는 사슬에 먼저 남긴다 — 이후 엔진이 다시 떠도 이 돈은 정산된다
        if (this.store) this.store.appendEvent('seat-in', { tid: t.tid, roomId: room.id, tableId: room.tableId, sessionId: s.sessionId, odcId: s.odcId, buyIn: s.buyIn, currency: s.currency });
        this.usedTickets.add(t.tid);
        this.liveSessions.add(s.sessionId);
        room.seats[seat] = s;
        for (const w of [...room.watchers.values()]) if (w.guest && w.odcId === s.odcId) this._dropWatch(room, w);   // [GUEST_WATCH_0_10_27] 앉으면 관전은 끝난다
        room.emptySince = null;
        this.tokens.set(token, { room, seat });
        this._armGone(room, s);   // 화면이 붙기 전까지도 시간을 잰다
        if (s.choosing) {   // [SEAT_CHOOSE_0_10_26] 90초 안에 고르지 않으면 지금 자리로 앉힌다(자리를 붙잡고 있지 않게)
            this.clock.setTimeout(() => { if (room.seats[s.seat] === s && s.choosing) this._sit(room, s, { seat: s.seat }); }, PICK_SEAT_MS);
        }
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        this._broadcastGate(room);
        this._maybeStart(room);
        return { token, roomId: room.id, tableId: room.tableId, seat, seedCommit: room.seedCommit };
    }

    /**
     * [TOPUP_0_10_30] 게임 중 추가 바이인 — 콘솔이 서명한 좌석표(topup)로 지금 앉은 세션(같은 sessionId·회원)에 칩을 더한다.
     *   받는 즉시 사슬에 'topup-ask'(돈이 들어왔다는 기록 — 엔진이 멈춰도 정산에 들어간다), 칩은 그 회원이 판에 들어 있으면
     *   판이 끝난 뒤(_afterHand), 아니면 바로 넣고 'topup' 을 남긴다. 판 도중 스택은 바뀌지 않는다(올인 금액이 판 중간에 바뀌지 않게).
     *   좌석표에 이 세션 번호가 박혀 있어 다른 자리·새 세션에는 쓰이지 않고, 좌석표 번호는 한 번만 쓰인다.
     */
    _topup(t, auth) {
        const room = this.rooms.get(t.room.id);
        if (!room) throw new TableError('topup', 'no such table');
        if (room.rules.mode === 'sng') throw new TableError('sng', 'no top-up in a sit & go');   // [SNG_0_10_92]
        if (!sameRules(room.rules, t.room)) throw new TableError('rules', 'ticket rules differ from the table');
        const s = room.seats.find((x) => x && x.sessionId === t.player.sessionId && x.odcId === t.player.odcId);
        if (!s) throw new TableError('topup', 'not seated at this table');
        if (s.held || s.leaving || s.kicked) throw new TableError('topup', 'seat is not playing');
        if (!(Number.isFinite(t.buyIn) && t.buyIn > 0)) throw new TableError('topup', 'bad amount');
        if (room.rules.rake.unit === 1 && !Number.isInteger(t.buyIn)) throw new TableError('topup', 'amounts must be whole chips in this table');
        if (this.store) this.store.appendEvent('topup-ask', { tid: t.tid, roomId: room.id, tableId: room.tableId, sessionId: s.sessionId, odcId: s.odcId, amount: t.buyIn, currency: t.currency || s.currency || '' });
        this.usedTickets.add(t.tid);
        (s.topups = s.topups || []).push({ tid: t.tid, amount: t.buyIn, currency: t.currency || s.currency || '' });
        const inHand = !!(room.hand && room.hand.seats.includes(s.seat));
        if (!inHand) this._applyTopups(room, s);
        else this._broadcast(room, 'topup', { seat: s.seat, amount: t.buyIn, pending: true });
        const own = this._signedBy(t, auth, s.boundFp);
        return { topup: true, pending: inHand, roomId: room.id, tableId: room.tableId, seat: s.seat, ...(own ? { token: s.token } : {}) };
    }

    /** [TOPUP_0_10_30] 기다리던 추가 바이인을 칩에 넣는다 — 사슬 'topup' 을 먼저 남기고 스택을 바꾼다 */
    _applyTopups(room, s) {
        const list = s.topups || [];
        s.topups = [];
        for (const x of list) {
            if (this.store) this.store.appendEvent('topup', { tid: x.tid, roomId: room.id, tableId: room.tableId, sessionId: s.sessionId, odcId: s.odcId, amount: x.amount, currency: x.currency });
            s.stack = round3(s.stack + x.amount);
            s.biAmt = round3((s.biAmt || 0) + x.amount);
            s.seatIn = round3((s.seatIn || 0) + x.amount);   // [ROOM_HIST_0_10_69]
            if (s.unit > 0) { const k = Math.max(1, Math.round(x.amount / s.unit)); s.bi = (s.bi || 0) + k; s.biNew = k; }
            this._broadcast(room, 'topup', { seat: s.seat, amount: x.amount, pending: false, stack: s.stack });
        }
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
    }

    /**
     * [RESUME_0_10_11] 앉아 있는 자리로 돌아오기 — 화면이 다시 열렸거나 다른 탭에서 열어 좌석 토큰이 없을 때.
     * 그 좌석표(tid)로 앉을 때 묶은 서명 키(boundFp)로 서명한 요청에만 그 자리의 토큰을 돌려준다(5분 안의 시각).
     * 새로 앉히거나 칩을 움직이지 않는다 — 이미 있는 자리에 다시 붙을 뿐. 키 없이 앉은 자리(boundFp 없음)는 돌아올 수 없다
     */
    resume(m) {
        const tid = String((m && m.tid) || '');
        const ts = Number(m && m.ts);
        const a = (m && m.auth) || {};
        if (!tid || !Number.isFinite(ts) || Math.abs(this.clock.now() - ts) > 5 * 60 * 1000) throw new TableError('resume', 'bad or stale resume request');
        let found = null;
        for (const room of this.rooms.values()) {
            const s = room.seats.find((x) => x && x.tid === tid);
            if (s) { found = { room, s }; break; }
        }
        if (!found || found.s.leaving) throw new TableError('resume', 'seat is gone');
        const { room, s } = found;
        let ok = false;
        try {
            const fp = C.fingerprint(a.sig);
            ok = !!s.boundFp && fp === s.boundFp && C.verify(C.importPublicJwk(a.sig), C.msgResume(tid, fp, ts), a.proof);
        } catch (_e) { ok = false; }
        if (!ok) throw new TableError('resume', 'not the key this seat was taken with');
        return { token: s.token, roomId: room.id, tableId: room.tableId, seat: s.seat, seedCommit: room.seedCommit };
    }

    /** 이 좌석표 입장 서명이 이 키(지문)로 됐나 — 키를 고정하지 않고 확인만 */
    _signedBy(t, auth, fp) {
        try {
            const a = auth || {};
            return C.fingerprint(a.sig) === fp && C.verify(C.importPublicJwk(a.sig), C.msgJoin(t.tid, fp), a.proof);
        } catch (_e) { return false; }
    }

    /** 연결이 모두 끊긴 좌석 — 정해진 시간 안에 다시 붙지 않으면 탈락(진행 중인 판은 폴드, 올인이면 그대로 결과까지). 나머지 판은 계속된다 */
    _armGone(room, s) {
        if (s.goneTimer) this.clock.clearTimeout(s.goneTimer);
        if (s.held) { s.goneTimer = null; return; }   // [REBUY_0_10_1] 잡아 둔 자리는 HOLD_MS 로만 끝난다
        if (room.rules.mode === 'sng') { s.goneTimer = null; return; }   // [SNG_0_10_92] 싯앤고 — 끊겨도 자리는 남는다(블라인드는 계속)
        s.goneTimer = this.clock.setTimeout(() => {
            s.goneTimer = null;
            if (room.seats[s.seat] === s && !s.clients.size && !s.leaving) this._leave(room, s, 'disconnected');
        }, this.disconnectGraceMs);
    }

    _openRoom(rules) {
        const { tableId, seedCommit } = this.engine.call('openTable', { meta: { roomId: rules.id } });
        const room = {
            id: rules.id, rules, tableId, seedCommit, seats: new Array(rules.maxPlayers).fill(null),
            dealer: null, handNo: 0, hand: null, startTimer: null, closing: false, emptySince: this.clock.now(),
            gate: true, session: null, sessionTimers: [],   // [READY_SESSION_0_10_6]
            watchers: new Map(),   // [WATCH_0_10_20] 관전 토큰 → 관전자
            paid: rules.paid ? { min: rules.paid.min, start: rules.paid.start || 0 } : null,   // [ROOM_TIME_0_10_147] 시간제 방 이용 시간(분 합계)·첫 판 시각
        };
        if (rules.mode === 'sng') {   // [SNG_0_10_92] 대기실(준비 완료) 없음 — 시작 시각이 되면 시작
            // [SNG_READY_0_10_104] 좌석표에 참가 인원(expect)이 있으면 첫 판 전 대기실 — 모두 들어와 준비하면 시작(_sngGateReady)
            room.gate = !!rules.sng.expect;
            room.sng = { startedAt: 0, endedAt: 0, ended: false, players: new Map(), out: [], startTimer: null, graceTimer: null };
        }
        this.rooms.set(room.id, room);
        return room;
    }

    // ------------------------------------------------------------ 명령

    // ------------------------------------------------------------ 관전 [WATCH_0_10_20]

    /**
     * 관전(방장) — 콘솔이 서명한 관전 좌석표(watch)로 들어온다. 자리·칩이 없고 판에 들지 않는다.
     * 받는 것: 모두에게 방송되는 이벤트(_broadcast)와 공개 상태(snapshotWatch) — 홀카드 봉투는 자리마다(_send)라 오지 않는다.
     * 할 수 있는 것: 채팅·나가기. 앉은 회원들은 누가 관전 중인지 본다(watch 이벤트)
     */
    _joinWatch(t) {
        let room = this.rooms.get(t.room.id);
        if (!room) room = this._openRoom(t.room);
        else if (!sameRules(room.rules, t.room)) throw new TableError('rules', 'ticket rules differ from the table');
        if (room.closing) throw new TableError('closed', 'table is closing');
        if (room.seats.some((x) => x && x.odcId === t.player.odcId)) throw new TableError('seat', 'player already at this table');
        this._paidMerge(room, t.room);   // [ROOM_TIME_0_10_147]
        for (const w of [...room.watchers.values()]) if (w.odcId === t.player.odcId) this._dropWatch(room, w);   // 같은 방장의 예전 관전 화면
        if ([...room.watchers.values()].filter((w) => w.guest === !!t.guest).length >= (t.guest ? MAX_GUESTS : MAX_WATCHERS)) throw new TableError('full', 'too many watchers');
        const token = crypto.randomBytes(24).toString('base64url');
        const w = { watch: true, guest: !!t.guest, token, tid: t.tid, odcId: t.player.odcId, nickname: t.player.nickname, avatar: t.player.avatar,
            currency: t.currency, display: t.display, clients: new Set(), chatRate: { last: 0, start: 0, n: 0 }, goneTimer: null, joinedAt: this.clock.now() };
        this.usedTickets.add(t.tid);
        room.watchers.set(token, w);
        this.tokens.set(token, { room, watch: w });
        this._armWatchGone(room, w);
        this._broadcast(room, 'watch', this._watchInfo(room));
        this._sendWatchList(room);
        return { token, roomId: room.id, tableId: room.tableId, watch: true, seedCommit: room.seedCommit };
    }

    _watchInfo(room) {
        const list = [...(room.watchers || new Map()).values()];
        // n·names = 방장, guests = 방 코드로 보는 회원 수 [GUEST_WATCH_0_10_27]
        const hosts = list.filter((w) => !w.guest);
        return { n: hosts.length, names: hosts.map((w) => w.nickname), guests: list.length - hosts.length };
    }

    /**
     * [WATCH_LIST_0_10_78] 누가 관전 중인지 — 이름은 관전 좌석표에 콘솔이 넣은 닉네임(방장은 「방장」·「주최N」), 들어온 시각. 카드·칩 정보는 없다.
     * [WATCH_LIST_ALL_0_10_87] 방장만 받던 목록을 테이블 모두(앉은 회원·코드 관전 회원 포함)에게 보낸다(운영 요청 12-02) — 화면은 알약을 눌러 열고 닫는다
     */
    _watchList(room) {
        return [...(room.watchers || new Map()).values()].map((w) => ({ nickname: w.nickname, guest: !!w.guest, since: w.joinedAt || 0 }));
    }

    _sendWatchList(room) {
        if (!room.watchers) return;
        const list = this._watchList(room);
        this._broadcast(room, 'watch-list', { list });   // [WATCH_LIST_ALL_0_10_87]
    }

    _armWatchGone(room, w) {
        if (w.goneTimer) this.clock.clearTimeout(w.goneTimer);
        w.goneTimer = this.clock.setTimeout(() => { w.goneTimer = null; if (!w.clients.size) this._dropWatch(room, w); }, WATCH_GONE_MS);
    }

    _dropWatch(room, w) {
        if (!room.watchers || !room.watchers.has(w.token)) return { ok: true };
        if (w.goneTimer) { this.clock.clearTimeout(w.goneTimer); w.goneTimer = null; }
        room.watchers.delete(w.token);
        this.tokens.delete(w.token);
        for (const c of w.clients) c.end();
        this._broadcast(room, 'watch', this._watchInfo(room));
        this._sendWatchList(room);
        return { ok: true };
    }

    _watchCommand(room, w, m) {
        if (w.guest && m.type !== 'leave') throw new TableError('watch', 'watchers can only watch');   // [GUEST_WATCH_0_10_27]
        switch (m.type) {
            case 'chat': return this._chat(room, w, m);
            case 'leave': return this._dropWatch(room, w);
            default: throw new TableError('watch', 'watchers can only chat');
        }
    }

    /** 관전 화면이 붙자마자 받는 공개 상태 — snapshot 과 같지만 내 자리·홀카드가 없다 */
    snapshotWatch(room, w) {
        const snap = this.snapshot(room, null);
        snap.me = { seat: -1, watch: true, guest: w.guest, odcId: w.odcId, nickname: w.nickname, currency: w.currency, display: w.display };
        snap.hole = null;
        snap.watchList = this._watchList(room);   // [WATCH_LIST_ALL_0_10_87] 모두
        return snap;
    }

    _auth(token) {
        const at = this.tokens.get(String(token || ''));
        if (!at) throw new TableError('auth', 'unknown token');
        if (at.watch) throw new TableError('watch', 'watchers can only chat');   // [WATCH_0_10_20]
        const s = at.room.seats[at.seat];
        if (!s || s.token !== token) throw new TableError('auth', 'seat is gone');
        return { room: at.room, s };
    }

    command(token, msg) {
        const wt = this.tokens.get(String(token || ''));
        if (wt && wt.watch) return this._watchCommand(wt.room, wt.watch, msg || {});   // [WATCH_0_10_20]
        const { room, s } = this._auth(token);
        const m = msg || {};
        // [SNG_0_10_92] 싯앤고 — 자리 비움·팁·붐팟·자리 바꾸기 없음
        if (room.rules.mode === 'sng' && ['sitout', 'back', 'tip', 'bombvote', 'repick'].includes(m.type)) throw new TableError('sng', 'not in a sit & go');
        // [BADUGI_0_10_96] 바둑이 — 붐팟·인더다크·게이지 자동 레이즈 없음 · [BD_NO_TB_0_10_97] 시간 연장(타임뱅크)도 없음(사용자 요청 12-06)
        if (room.rules.game === 'badugi' && ['bombvote', 'dark', 'peek', 'raising', 'timebank'].includes(m.type)) throw new TableError('badugi', 'not in badugi');
        switch (m.type) {
            case 'keys': return this._keys(room, s, m);
            case 'entropy': return this._entropy(room, s, m);
            case 'act': return this._act(room, s, m);
            case 'ready': return this._ready(room, s, m);   // [READY_SESSION_0_10_6]
            case 'forfeit': return this._sngForfeit(room, s);   // [SNG_FORFEIT_0_10_104]
            case 'bombvote': return this._bombVote(room, s, m);   // [BOMB_POT_0_10_31]
            case 'sit': return this._sit(room, s, m);   // [SEAT_CHOOSE_0_10_26]
            case 'repick': return this._repick(room, s);   // [SEAT_REPICK_0_10_26]
            case 'sitout': return this._sitout(room, s, true);    // [AWAY_0_10_16]
            case 'back': return this._sitout(room, s, false);
            case 'leave': return this._leave(room, s, 'left');
            case 'timebank': return this._timeBank(room, s);
            case 'emote': return this._emote(room, s, m);
            case 'chat': return this._chat(room, s, m);
            case 'tip': return this._tip(room, s, m);
            case 'raising': return this._raising(room, s, m);
            case 'dark': return this._dark(room, s, m);
            case 'show': return this._show(room, s, m);
            case 'peek': return this._peek(room, s);   // [DARK_PEEK_0_10_11]
            case 'rebuy': return this._rebuyAsk(room, s);
            case 'wash': return this._wash(room, s, m);   // [WASH_0_10_94]
            default: throw new TableError('input', 'unknown command');
        }
    }

    _keys(room, s, m) {
        // 이 자리의 서명 키는 입장 때(또는 처음 등록 때)의 키여야 한다
        let fp = null;
        try { fp = C.fingerprint(m.sig); } catch (_e) { /* 아래에서 거절 */ }
        if (!fp || (s.boundFp && fp !== s.boundFp)) {
            // 앉은 뒤 인증값(서명 키)이 바뀌었다 — 그 자리는 탈락(폴드 후 정산). [SNG_0_10_92] 싯앤고는 자리를 그대로 두고 거절만
            if (room.rules.mode !== 'sng') this._leave(room, s, 'auth-changed');
            throw new TableError('keys', 'signing key changed after sitting down');
        }
        const r = this.engine.call('registerKeys', { tableId: room.tableId, odcId: s.odcId, sig: m.sig, ecdh: m.ecdh, proof: m.proof });
        if (!r.ok) throw new TableError(r.code === 'auth' ? 'keys' : (r.code || 'keys'), r.error);   // [DEAL_HEAL_0_10_33] 좌석 토큰 'auth' 와 섞지 않는다
        s.keys = true;
        s.boundFp = fp;
        s.sigJwk = m.sig;   // 팁 서명 확인용(칩이 움직이는 팁은 본인 서명이 있어야 한다)
        this._maybeStart(room);
        return { ok: true, sigFp: r.sigFp, ecdhFp: r.ecdhFp, confirm: r.confirm, seedCommit: r.seedCommit };
    }

    _entropy(room, s, m) {
        const r = this.engine.call('addEntropy', { tableId: room.tableId, odcId: s.odcId, seedCommit: m.seedCommit, hex: m.hex, sig: m.sig });
        // [DEAL_HEAL_0_10_33] 엔진 'auth'(키 없음·서명 틀림)는 'nokey' 로 — 화면은 'auth' 를 「좌석 토큰이 죽었다」로 알고 토큰을 지웠다
        if (!r.ok) throw new TableError(r.code === 'auth' ? 'nokey' : (r.code || 'entropy'), r.error);
        s.entropyFor = String(m.seedCommit);   // 이 씨앗 약속으로 섞는 판에 들 수 있다
        this._maybeStart(room);
        return { ok: true };
    }

    _act(room, s, m) {
        const h = room.hand;
        if (!h || h.toAct !== s.seat) throw new TableError('turn', 'not your turn');
        if (Number(m.q) !== h.q) throw new TableError('turn', 'stale turn');
        // [CHIP_UNIT_0_10_6] 원화 방 — 베팅은 1원 단위(서명된 금액을 바꿀 수 없으니 받지 않는다)
        if (room.rules.rake.unit === 1 && !Number.isInteger(Number(m.amount) || 0)) throw new TableError('input', 'amount must be whole chips');
        const entry = { k: 'act', seat: s.seat, q: h.q, action: String(m.action || ''), amount: Number(m.amount) || 0, sig: m.sig };
        if (Array.isArray(m.discard)) entry.discard = m.discard.slice(0, 5).map(Number);   // [BADUGI_0_10_96] 버릴 카드(덱 위치) — 엔진이 서명·내 카드인지 확인
        const r = this.engine.call('act', { handId: h.handId, entry });
        if (!r.ok) throw new TableError(r.code || 'act', r.error);
        if (r.draw) this._drew(room, r.draw);
        s.timeouts = 0;
        this._afterAction(room, s.seat, r.res, 'act');
        return { ok: true, res: r.res };
    }

    /** 타임뱅크 1장 — 내 차례에, 한 차례에 한 번, 남은 시간 + TIME_BANK_MS. 칩·카드와 무관해 좌석 토큰만으로 된다 */
    _timeBank(room, s) {
        const h = room.hand;
        if (!h || h.toAct !== s.seat || !h.timer) throw new TableError('turn', 'not your turn');
        if (s.timeBank <= 0) throw new TableError('timebank', 'no time bank left');
        if (h.timeBankQ === h.q) throw new TableError('timebank', 'time bank already used this turn');
        s.timeBank -= 1;
        h.timeBankQ = h.q;
        h.deadline += TIME_BANK_MS;
        const seat = h.toAct, q = h.q;
        this.clock.clearTimeout(h.timer);
        h.timer = this.clock.setTimeout(() => this._timeout(room, seat, q), Math.max(0, h.deadline - this.clock.now()));
        this._broadcast(room, 'turn', this._turnInfo(room));
        this._broadcast(room, 'timebank', { seat, left: s.timeBank, addedMs: TIME_BANK_MS });
        return { ok: true, left: s.timeBank, deadline: h.deadline };
    }

    /** 감정 이모티콘 — 정해진 목록만, 같은 방 좌석에 전달만 한다(기록·로그 없음) */
    _emote(room, s, m) {
        const id = String(m.id || '');
        if (!EMOTES.includes(id)) throw new TableError('input', 'unknown emote');
        const now = this.clock.now();
        if (now - s.emoteAt < EMOTE_GAP_MS) throw new TableError('rate', 'too fast');
        s.emoteAt = now;
        this._broadcast(room, 'emote', { seat: s.seat, id });
        return { ok: true };
    }

    /**
     * 「레이즈 중」 — 내 차례에 레이즈 금액을 고르는 동안 같은 방에 알린다(예전 게임의 raise_adjusting). 금액·카드는 없다.
     * 내 차례일 때만, 0.3초에 한 번까지. 차례가 끝나면 화면이 스스로 지운다.
     */
    _raising(room, s, m) {
        const h = room.hand;
        if (!h || h.toAct !== s.seat) return { ok: true, ignored: true };
        const now = this.clock.now();
        if (now - s.raisingAt < RAISING_GAP_MS) return { ok: true, ignored: true };
        s.raisingAt = now;
        this._broadcast(room, 'raising', { seat: s.seat, active: !!m.active, q: h.q });
        // [RAISE_TIME_0_10_9] 레이즈 금액을 고르기 시작하면 한 차례에 한 번 +10초(원본 RAISE_TIME_ADD). 차례 시간만 늘고 액션·칩은 그대로
        if (m.active && h.timer && h.raiseAddQ !== h.q) {
            h.raiseAddQ = h.q;
            h.deadline += RAISE_ADD_MS;
            const seat = h.toAct, q = h.q;
            this.clock.clearTimeout(h.timer);
            h.timer = this.clock.setTimeout(() => this._timeout(room, seat, q), Math.max(0, h.deadline - this.clock.now()));
            this._broadcast(room, 'turn', this._turnInfo(room));
            this._broadcast(room, 'raise-time', { seat, addedMs: RAISE_ADD_MS });
            return { ok: true, addedMs: RAISE_ADD_MS, deadline: h.deadline };
        }
        return { ok: true };
    }

    /**
     * [SHOW_CARDS_0_10_9] 폴드승한 사람이 자기 카드를 보여 준다 ([SHOW_LOSER_0_10_72] 이제 폴드한 사람도) — 'left' | 'right' | 'both', 결과 뒤 다음 판 전까지 한 번.
     * 칩·결과와 무관하고 판은 끝났다. 보내는 것은 그 카드의 opening(덱 위치·카드·소금)뿐이라 화면이 판 시작 때 받은 카드 약속과 대조한다
     * (운영 서버가 다른 카드를 끼워 넣을 수 없다). 다른 사람 카드·덱·씨앗은 보내지 않는다.
     */
    _show(room, s, m) {
        const sh = room.showable && room.showable.seats[s.seat];
        if (!sh || sh.who !== s) throw new TableError('show', 'nothing to show');
        if (sh.shown) throw new TableError('show', 'already shown');
        if (this.clock.now() > room.showable.until || room.hand) throw new TableError('show', 'too late to show');
        const which = String(m.which || '');
        // [OMAHA_0_10_23] 오마하(홀카드 4·5장)는 「모두 보여 주기」만 — 내 카드 전부
        const many = sh.hole.length > 2;
        const pick = which === 'both' ? sh.hole.map((_c, k) => k) : many ? null : which === 'left' ? [0] : which === 'right' ? [1] : null;
        if (!pick) throw new TableError('input', 'bad show choice');
        const { seed, handId, deck } = room.showable;
        const cards = pick.map((k) => opening(seed, handId, deck, deck.indexOf(sh.hole[k])));
        sh.shown = true;
        this._broadcast(room, 'shown', { handId, seat: s.seat, which, cards });
        return { ok: true, cards: cards.length };
    }

    /**
     * 인더다크 — 다음 판 내 패를 보지 않고 친다(예전 게임과 같은 한 판짜리 예약). 판 시작 때 예약한 좌석을 방에 알리고,
     * 화면은 그 판 동안 내 패를 가린다. 베팅 규칙·카드는 그대로다(남의 카드가 새지도, 내 카드를 운영자가 보지도 않는다).
     */
    _dark(room, s, m) {
        s.darkNext = !!m.on;
        this._send(s, 'dark', { reserved: s.darkNext });
        return { ok: true, reserved: s.darkNext };
    }
    /**
     * [DARK_PEEK_0_10_11] 인 더 다크 판에서 플랍부터 내 카드를 본다 — 카드는 원래 내 브라우저에 있다(봉투). 엔진이 하는 일은
     * 「이 자리는 이제 다크가 아니다」를 모두에게 알리는 것뿐(상대가 알 수 있게). 카드·판 진행·돈은 바뀌지 않는다
     */
    _peek(room, s) {
        const h = room.hand;
        if (!h || !(h.dark || []).includes(s.seat)) throw new TableError('input', 'not in the dark');
        if (h.stage === 'preflop') throw new TableError('input', 'you can look from the flop');
        h.dark = h.dark.filter((x) => x !== s.seat);
        this._broadcast(room, 'peek', { handId: h.handId, seat: s.seat });
        return { ok: true };
    }

    /** 채팅 — 제어문자 제거·200자, 도배 제한. 같은 방 좌석에 전달만 하고 저장·로그·콘솔 전송은 없다 */
    _chat(room, s, m) {
        const text = String(m.text == null ? '' : m.text).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, CHAT_MAX);
        if (!text) throw new TableError('input', 'empty message');
        const now = this.clock.now(), r = s.chatRate;
        if (now - r.start > CHAT_WINDOW_MS) { r.start = now; r.n = 0; }
        if (now - r.last < CHAT_GAP_MS || r.n >= CHAT_PER_WINDOW) throw new TableError('rate', 'too fast');
        r.last = now; r.n += 1;
        // [WATCH_0_10_20] 관전 중인 방장 채팅 — 자리 없음(seat -1), host 표시(화면이 밝은 금빛으로)
        this._broadcast(room, 'chat', s.watch ? { seat: -1, host: true, nickname: s.nickname, text, at: now } : { seat: s.seat, nickname: s.nickname, text, at: now });
        return { ok: true };
    }

    /**
     * 팁 — 칩이 움직이므로 보내는 사람의 서명(msgTip, 좌석마다 1부터 하나씩 느는 번호)이 있어야 한다.
     * 받으면 연출만 바로 알리고, 칩은 판이 끝난 뒤(_settleTips) 옮긴다. 그때 스택이 모자라거나 한쪽이 일어나면 취소.
     */
    /**
     * [WASH_0_10_94] 워싱 — 앉은 채로 칩의 2/3 를 빼서 정산한다(300만 → 200만 빼고 100만으로 계속).
     *   회원 서명 요청(n 번째, 한 번만), 게임 시간(타임)당 한 번 — 게임 시간이 없는 방은 이 테이블에서 한 번.
     *   판에 들어 있으면 판이 끝난 뒤(_afterHand) 그때 칩 기준, 아니면 바로. 판 도중 스택은 바뀌지 않는다.
     *   뺀 칩은 엔진이 서명한 'wash' 정산서로 콘솔에 — 선불 좌석은 보유금으로, 후불 좌석은 마지막 정산에 더해진다.
     */
    _washKey(room) {
        const st = room.session ? room.session.startedAt : (room.lastSessionStart || 0);
        return st ? 's' + st : 'none';
    }

    _wash(room, s, m) {
        if (room.rules.mode === 'sng') throw new TableError('sng', 'no washing in a sit & go');
        if (room.rules.noWash) throw new TableError('wash', 'washing is off in this room');   // [NO_WASH_0_10_102]
        if (s.held || !(s.stack > 0)) throw new TableError('wash', 'no chips to wash');
        if (s.leaving || s.kicked) throw new TableError('wash', 'you are leaving the table');
        if (s.washAsk) throw new TableError('wash', 'already requested');
        room.washN = room.washN || new Map(); room.washUsed = room.washUsed || new Map();
        const n = Number(m.n);
        if (!Number.isInteger(n) || n !== (room.washN.get(s.odcId) || 0) + 1) throw new TableError('wash', 'stale wash number');
        let ok = false;
        try { ok = !!s.sigJwk && C.verify(C.importPublicJwk(s.sigJwk), C.msgWash(room.tableId, s.odcId, n), m.sig); } catch (_e) { ok = false; }
        if (!ok) throw new TableError('wash', 'bad wash signature');
        const key = this._washKey(room);
        if (room.washUsed.get(s.odcId) === key) throw new TableError('wash', 'already washed in this game time');
        room.washN.set(s.odcId, n);
        room.washUsed.set(s.odcId, key);
        s.washAsk = { n, key };
        const inHand = !!(room.hand && room.hand.seats.includes(s.seat));
        if (!inHand) this._applyWash(room, s);
        else this._send(s, 'wash', { seat: s.seat, pending: true });
        return { ok: true, n, pending: inHand };
    }

    _applyWash(room, s) {
        const a = s.washAsk;
        s.washAsk = null;
        if (!a) return;
        const unit = room.rules.rake && room.rules.rake.unit === 1 ? 1 : 0.001;
        const amount = round3(Math.floor((s.stack * WASH_NUM / WASH_DEN) / unit + 1e-9) * unit);
        if (!(amount > 0) || s.held || s.leaving || s.kicked) {   // 그 판에서 칩을 다 잃었거나 나가는 중 — 취소(이번 타임 횟수도 돌려준다)
            if (room.washUsed && room.washUsed.get(s.odcId) === a.key) room.washUsed.delete(s.odcId);
            this._send(s, 'wash', { seat: s.seat, cancelled: true });
            return;
        }
        const before = s.stack;
        const note = { v: 1, kind: 'wash', roomId: room.id, tableId: room.tableId, tid: s.tid, sessionId: s.sessionId, odcId: s.odcId, currency: s.currency || '',
            amount, stackBefore: before, stackAfter: round3(before - amount), n: a.n, at: this.clock.now(), engineSigFp: this.engine.call('info').keys.sigFp };
        const sig = this.engine.signNote(note);
        if (this.store) this.store.appendEvent('wash', { note, sig });
        this.outbox('wash', { note, sig });
        s.stack = note.stackAfter;
        s.washOut = round3((s.washOut || 0) + amount);
        this._broadcast(room, 'wash', { seat: s.seat, amount, stack: s.stack });
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
    }

    _tip(room, s, m) {
        const h = room.hand;   // [TIP_FREE_0_10_88] 판이 없어도·리버에서도 보낸다
        if (s.held) throw new TableError('tip', 'not enough chips');
        if (s.leaving) throw new TableError('tip', 'you are leaving the table');
        const to = room.seats[Number(m.to)];
        if (!to || to === s || to.held) throw new TableError('input', 'bad tip target');   // [REBUY_0_10_1] 정산한 자리는 받지 않는다
        if (to.leaving) throw new TableError('tip', 'that player is leaving the table');
        const type = String(m.gift || '');   // 명령 이름이 type 이라 팁 종류는 gift
        if (!TIP_TYPES.includes(type)) throw new TableError('input', 'unknown tip type');
        const n = Number(m.n);
        if (!Number.isInteger(n) || n !== s.tipN + 1) throw new TableError('tip', 'stale tip number');
        // [TIP_HOUSE_0_10_12] 좌석표에 팁 금액이 있으면 그 금액(원화 방 1,000원)이고 칩은 본사로 — 받는 사람에게는 연출만
        const house = room.rules.tip > 0;
        // [TIP_FREE_0_10_88] 받는 회원에게 가는 팁 한 개 금액 — 좌석표 tipGive(원화 방 1,000원, 콘솔이 정함), 없으면 예전처럼 BB
        const amount = house ? room.rules.tip : (room.rules.tipGive > 0 ? room.rules.tipGive : room.rules.bb);
        let ok = false;
        try { ok = !!s.sigJwk && C.verify(C.importPublicJwk(s.sigJwk), C.msgTip(room.tableId, s.odcId, n, to.seat, type, amount), m.sig); } catch (_e) { ok = false; }
        if (!ok) throw new TableError('tip', 'bad tip signature');   // 'auth' 가 아니다 — 좌석 토큰은 멀쩡하다
        const now = this.clock.now();
        if (now - s.tipAt < TIP_COOLDOWN_MS) throw new TableError('rate', 'too fast');
        // 지금 가진 칩 — 판에 든 좌석은 판 안의 스택. 이미 예약한 팁까지 더해 본다(같은 칩을 두 번 약속하지 않는다)
        const p = h && h.seats.includes(s.seat) ? this._core(h).seats.get(s.seat) : null;
        const live = p ? p.stack : s.stack;
        const queued = s.tips.reduce((a, x) => a + x.amount, 0);
        if (live < round3(queued + amount)) throw new TableError('tip', 'not enough chips');
        s.tipN = n; s.tipAt = now;
        s.tips.push({ to, toSeat: to.seat, type, amount, n, sig: String(m.sig), house });
        this._broadcast(room, 'tip', { from: s.seat, to: to.seat, type, amount, queued: !!h });
        if (!h) this._settleTips(room);   // [TIP_FREE_0_10_88] 판 사이 — 칩이 판에 묶여 있지 않으니 바로 옮긴다
        return { ok: true, n };
    }

    /** 판이 끝난 뒤 예약된 팁을 옮긴다 — 사슬에 먼저 남기고(서명 포함) 스택을 바꾼다 */
    _settleTips(room) {
        for (const s of room.seats) {
            if (!s || !s.tips.length) continue;
            const list = s.tips;
            s.tips = [];
            for (const x of list) {
                const to = x.to;
                // [TIP_HOUSE_0_10_12] 본사 팁은 받는 사람이 그사이 일어나도 보낸 사람 칩으로 낸다(받는 사람 칩은 안 바뀐다)
                const ok = room.seats[s.seat] === s && !s.leaving && s.stack >= x.amount && (x.house || (room.seats[x.toSeat] === to && !to.leaving && !to.held));
                if (ok && this.store) {
                    this.store.appendEvent('tip', { tableId: room.tableId, roomId: room.id, fromSession: s.sessionId, toSession: to.sessionId,
                        fromOdc: s.odcId, toOdc: to.odcId, toSeat: x.toSeat, n: x.n, type: x.type, amount: x.amount, sigJwk: s.sigJwk, sig: x.sig, ...(x.house ? { house: true } : {}) });
                }
                if (!ok) { this._broadcast(room, 'tip-cancel', { from: s.seat, to: x.toSeat, amount: x.amount }); continue; }
                s.stack = round3(s.stack - x.amount);
                if (!x.house) to.stack = round3(to.stack + x.amount);
                const stacks = { [s.seat]: s.stack };
                if (!x.house) stacks[x.toSeat] = to.stack;
                this._broadcast(room, 'tip-done', { from: s.seat, to: x.toSeat, type: x.type, amount: x.amount, house: !!x.house, stacks });
            }
        }
    }

    // ------------------------------------------------------------ 올인 뒤 재바이인 [REBUY_0_10_1]

    /** 칩이 0 인 좌석인가 — 판에 들 수 없다(「올인」 표시) */
    _busted(s) {
        return !(s.stack > 0);
    }

    /**
     * 칩 0 — 종전처럼 바로 정산한다(정산서 cashOut 0, 사슬·콘솔). 자리는 HOLD_MS 동안 그 회원 몫으로 둔다:
     * 화면은 붙어 있어 「바이인 신청」·나가기를 누를 수 있고, 판에는 들지 않으며, 다른 회원이 앉거나 팁을 보낼 수 없다.
     */
    _hold(room, s) {
        if (s.held) return;
        this._settle({ roomId: room.id, tid: s.tid, sessionId: s.sessionId, odcId: s.odcId, buyIn: s.buyIn, currency: s.currency,
            cashOut: 0, rakePaid: s.rakePaid, hands: s.hands, reason: 'busted' });
        this.liveSessions.delete(s.sessionId);
        s.held = true; s.rebuy = null; s.tips = []; this._clearAway(s);
        if (s.goneTimer) { this.clock.clearTimeout(s.goneTimer); s.goneTimer = null; }
        s.holdTimer = this.clock.setTimeout(() => { s.holdTimer = null; if (room.seats[s.seat] === s) this._release(room, s, 'busted'); }, HOLD_MS);
        this._send(s, 'busted', { holdMs: HOLD_MS });
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
    }

    /** 잡아 둔 자리를 비운다 — 정산은 _hold 때 이미 했다(정산서를 다시 내지 않는다) */
    _release(room, s, reason) {
        if (s.holdTimer) { this.clock.clearTimeout(s.holdTimer); s.holdTimer = null; }
        if (s.goneTimer) { this.clock.clearTimeout(s.goneTimer); s.goneTimer = null; }
        room.seats[s.seat] = null;
        this.tokens.delete(s.token);
        if (reason !== 'rebuy') this._send(s, 'settled', { cashOut: 0, reason });
        for (const c of s.clients) c.end();
        this._broadcast(room, 'seat', { seat: { seat: s.seat, empty: true } });
        if (room.seats.every((x) => !x)) room.emptySince = this.clock.now();
        this._seatsChanged(room);   // [READY_SESSION_0_10_6]
    }

    /** 「바이인 신청」 — 같은 방 모두에게 말풍선만. 신청·승인·좌석표는 처음 앉을 때와 같은 길(화면이 로비로 간다). 사슬·콘솔로 가는 것 없음 */
    _rebuyAsk(room, s) {
        if (!s.held) throw new TableError('rebuy', 'only a seat with no chips can ask for a buy-in');
        if (s.rebuy !== 'asked') { s.rebuy = 'asked'; this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) }); }
        return { ok: true, roomId: room.id };
    }

    /**
     * [AWAY_0_10_16] 자리 비움 — 다음 판부터 카드를 받지 않는다(진행 중인 판은 내 차례가 오면 바로 체크/폴드, 시간 초과로 세지 않는다).
     * 「돌아왔어요」로 풀면 다음 판부터 다시 든다. AWAY_MS(10분) 동안 풀지 않으면 나가기(정산) — 이유 'away'.
     * 칩·카드와 무관해 좌석 토큰만으로 된다. 끝나는 시각(awayUntil)은 모두에게 보인다(자리 표시용)
     */
    _sitout(room, s, on) {
        if (s.held || s.leaving) throw new TableError('sitout', 'this seat cannot sit out now');
        if (!on && s.bombOut) throw new TableError('bombout', 'you voted against the bomb pot — you are back when it ends');   // [BOMB_OUT_0_10_74]
        if (on) {
            this._awayOn(room, s);
        } else {
            this._clearAway(s);
            s.timeouts = 0;
        }
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        if (room.gate) this._broadcastGate(room);
        const h = room.hand;
        if (on && h && h.toAct === s.seat) this._timeout(room, s.seat, h.q);   // 지금 내 차례면 기다리지 않는다
        else this._maybeStart(room);
        return { ok: true, sitout: s.sitout, awayUntil: s.awayUntil || 0 };
    }

    /** 자리 비움 켜기 — 스스로(sitout) 또는 연속 시간 초과(_timeout). 끝나는 시각까지 안 돌아오면 나가기 */
    _awayOn(room, s) {
        if (!s.sitout) { s.sitout = true; s.awayUntil = this.clock.now() + (this.awayMs || AWAY_MS); }
        s.ready = false;
        if (s.awayTimer) this.clock.clearTimeout(s.awayTimer);
        s.awayTimer = this.clock.setTimeout(() => {
            s.awayTimer = null;
            if (room.seats[s.seat] === s && s.sitout && !s.leaving && !s.held) this._leave(room, s, 'away');
        }, Math.max(0, s.awayUntil - this.clock.now()));
    }

    _clearAway(s) {
        s.sitout = false; s.awayUntil = 0;
        if (s.awayTimer) { this.clock.clearTimeout(s.awayTimer); s.awayTimer = null; }
    }

    /**
     * [KICK_0_10_27] 방장 강퇴(콘솔 서명) — 치던 판은 끝까지 친다: 폴드시키지 않고 차례·시간·카드도 그대로다.
     * 판에 들어 있지 않으면 바로, 들어 있으면 그 판이 끝난 뒤 일어나기와 똑같이 정산한다(이유 'kicked' 가 사슬에 남는다).
     */
    /**
     * [BOMB_TEST_0_10_31] 방장이 정한 「다음 판부터 붐팟 N판」(콘솔 서명).
     *   [HOST_BOMB_0_10_101] 운영 기능(사용자 결정 12-07) — 운영 엔진도 받는다(종전 개발 엔진만). 카드·순서는 건드리지 않고 10BB 앤티·프리플랍 베팅 없음만,
     *   모두에게 'bombnext' 방송(by:'host'), 판 기록 bomb·antes 는 투표 붐팟과 같아 verify 가 재현한다
     */
    bombTest(order) {
        const { roomId, count } = verifyBombTest(order, this.consoleKey, this.clock.now());
        const room = this.rooms.get(roomId);
        if (!room) return { found: false };
        if (room.rules.mode === 'sng') throw new TableError('sng', 'not in a sit & go');   // [SNG_0_10_92]
        room.bombLeft = count;   // [BOMB_COUNT_0_10_69] 다음 판부터 count 판 붐팟(종전 bombNext 한 판)
        this._broadcast(room, 'bombnext', { set: true, left: count, by: 'host' });
        return { found: true, left: count };
    }

    /**
     * [STOP_NEXT_0_10_69] 방장 「다음 판 뒤 게임 종료 · 모두 대기」(콘솔 서명) — 지금 판이 끝나면(판이 없으면 바로) 게임 시간을 끝내고 준비 대기실로.
     *   아무도 일어나지 않고 칩·자리 그대로, 정산 없음. 다시 시작하려면 모두 「준비 완료」. cancel 이면 예약을 푼다
     */
    stopNext(order) {
        const { roomId, cancel } = verifyStopNext(order, this.consoleKey, this.clock.now());
        const room = this.rooms.get(roomId);
        if (!room) return { found: false };
        if (room.rules.mode === 'sng') throw new TableError('sng', 'not in a sit & go');   // [SNG_0_10_92]
        if (cancel) {
            room.stopNext = false;
            this._broadcast(room, 'stopnext', { set: false });
            return { found: true, set: false };
        }
        if (room.hand) {
            room.stopNext = true;
            this._broadcast(room, 'stopnext', { set: true });
            return { found: true, set: true, pending: true };
        }
        this._stopNow(room, 0);
        return { found: true, set: true, pending: false };
    }

    /**
     * [ROOM_TIME_0_10_147] 내 회원 전용 시간제 방 — 방장이 본사에 이용료를 내고 이용 시간을 늘렸다(콘솔 서명 주문, min = 낸 시간 합계).
     *   게임 시간이 돌고 있으면 끝 시각을 늦추고(마지막 판들에 들어갔으면 취소하고 그대로 이어서), 시간이 끝나 대기실에 있으면 다시 시작할 수 있게 한다.
     *   카드·칩·자리·베팅과 무관 — 판을 새로 시작해도 되는 시각만 바뀐다. 같은 주문을 다시 보내도(합계가 같으면) 아무 일도 없다
     */
    setTime(order) {
        const o = verifyRoomTime(order, this.consoleKey, this.clock.now());
        const room = this.rooms.get(o.roomId);
        if (!room) return { found: false };
        if (!room.paid) throw new TableError('time', 'not a paid-time table');
        if (o.min <= room.paid.min) return { found: true, applied: true, same: true, ...this._paidInfo(room) };
        this._paidSet(room, o.min);
        return { found: true, applied: true, ...this._paidInfo(room) };
    }

    _paidDeadline(room) {
        const p = room.paid;
        return p && p.start ? p.start + p.min * 60000 : 0;
    }

    /** 이용 시간이 끝났고 게임 시간도 돌지 않는다 — 대기실에서 새로 시작하지 않는다(방장이 연장하면 풀림) */
    _paidExpired(room) {
        const p = room.paid;
        return !!p && !!p.start && !room.session && this.clock.now() >= this._paidDeadline(room);
    }

    _paidInfo(room) {
        const p = room.paid;
        if (!p) return null;
        return { min: p.min, start: p.start, deadline: this._paidDeadline(room), expired: this._paidExpired(room), serverNow: this.clock.now() };
    }

    /** 다른 좌석표가 더 긴 이용 시간을 들고 왔다(주문이 늦거나 엔진이 다시 떴을 때) — 콘솔이 서명한 값이라 받는다. 줄이지는 않는다 */
    _paidMerge(room, rules) {
        if (!room.paid || !rules || !rules.paid) return;
        if (!room.paid.start && rules.paid.start) room.paid.start = rules.paid.start;
        if (rules.paid.min > room.paid.min) this._paidSet(room, rules.paid.min);
    }

    _paidSet(room, min) {
        const added = min - room.paid.min;
        room.paid.min = min;
        const ss = room.session;
        if (ss && room.paid.start) {
            if (ss.finalLeft !== null) {   // 마지막 판들 — 취소하고 그대로 이어서 친다
                ss.finalLeft = null; ss.finalNo = 0; ss.finalTotal = undefined; ss.bomb = false;
                if (ss.bombOut) { this._bombOutRelease(room); ss.bombOut = null; }
            }
            ss.vote = null;   // 붐팟 투표는 새 끝 시각 5분 전에 다시
            this._paidSchedule(room, this._paidDeadline(room));
            this._broadcastSession(room, 'extend');
            this._sessionLog(room, 'extend');
        }
        this._broadcast(room, 'paid', { ...this._paidInfo(room), added });
        if (room.gate) { this._broadcastGate(room); this._maybeStart(room); }
    }

    /** 게임 시간 끝 시각을 다시 정하고 안내·투표·시간 끝 타이머를 다시 건다 */
    _paidSchedule(room, endsAt) {
        const ss = room.session;
        const ms = Math.max(0, endsAt - this.clock.now());
        ss.endsAt = endsAt;
        ss.warned = ms <= FINAL_WARN_MS;
        this._clearSessionTimers(room);
        if (ms > FINAL_WARN_MS) room.sessionTimers.push(this.clock.setTimeout(() => this._sessionWarn(room), ms - FINAL_WARN_MS));
        room.sessionTimers.push(this.clock.setTimeout(() => this._bombVoteOpen(room), Math.max(0, ms - BOMB_VOTE_MS)));
        room.sessionTimers.push(this.clock.setTimeout(() => this._sessionTimeUp(room), ms));
    }

    _stopNow(room, delayMs) {
        room.stopNext = false;
        room.bombLeft = 0;
        if (room.session) this._endSession(room, delayMs, { reseat: false, reason: 'host' });
        else if (!room.gate) this._rearmGate(room, delayMs);
        this._broadcast(room, 'stopnext', { set: false, done: true });
    }

    /**
     * [ROOM_STAKES_0_10_79] 방장 「판돈 바꾸기」(콘솔 서명) — 대기실에서만(판이 없고, 게임 시간이 돌지 않을 때). 칩·자리·카드는 그대로.
     *   테이블 규칙의 SB·BB·레이크 상한·1바이인(표시)만 바꾸고, 모두의 준비를 풀어 새 판돈을 보고 다시 「준비 완료」를 누르게 한다.
     *   사슬 'stakes' 사건과 모두에게 'stakes' 방송으로 남는다(누가 언제 무엇으로 바꿨는지 공개). 이후 판 기록에는 새 SB·BB 가 들어간다.
     *   이 뒤의 좌석표는 새 규칙이어야 앉는다(sameRules) — 콘솔은 엔진이 받아들인 다음에 방 판돈을 바꾼다
     */
    setStakes(order) {
        const o = verifyStakes(order, this.consoleKey, this.clock.now());
        const room = this.rooms.get(o.roomId);
        if (!room) return { found: false };
        if (room.rules.mode === 'sng') throw new TableError('sng', 'not in a sit & go');   // [SNG_0_10_92] 블라인드는 레벨표대로만
        const r = room.rules;
        const same = r.sb === o.sb && r.bb === o.bb && (r.rake.cap || 0) === o.cap;
        if (same) return { found: true, applied: true, same: true };   // 다시 보낸 주문 — 이미 그 판돈
        if (r.sb !== o.prev.sb || r.bb !== o.prev.bb) throw new TableError('stakes', 'table stakes changed — reload');
        if (room.closing) throw new TableError('closed', 'table is closing');
        if (room.hand || room.settling || !room.gate || room.session) throw new TableError('stakes', 'stakes can change only in the waiting room (no hand, game time not running)');
        const prev = { sb: r.sb, bb: r.bb, cap: r.rake.cap || 0 };
        const rake = { ...r.rake };
        if (o.cap > 0) rake.cap = o.cap; else delete rake.cap;
        room.rules = { ...r, sb: o.sb, bb: o.bb, rake, ...(o.unit > 0 ? { unit: o.unit } : {}) };
        room.bombLeft = 0;
        if (o.unit > 0) for (const x of room.seats) if (x) x.unit = o.unit;   // 「바이인 신청·추가 바이인」 버튼의 1바이인(표시용)
        if (this.store) {
            try { this.store.appendEvent('stakes', { roomId: room.id, tableId: room.tableId, sb: o.sb, bb: o.bb, cap: o.cap, was: prev }); }   // [EVENT_FIELDS_0_10_95] 옛 판돈은 was (prev 는 사슬 칸)
            catch (e) { console.error('[TABLE] stakes log failed:', e && e.message); }
        }
        this._broadcast(room, 'stakes', { sb: o.sb, bb: o.bb, cap: o.cap, unit: room.rules.unit || 0, prev });
        this._rearmGate(room);   // 준비를 모두 풀고(카운트다운도 멈춤) 대기실을 다시 알린다
        return { found: true, applied: true };
    }

    /**
     * [ROOM_SIZE_0_10_89] 방장 「인원 바꾸기」 9 ↔ 11(콘솔 서명). 판이 돌고 있으면 「이번 판이 끝나면 다음 판부터 N인」을 알리고,
     *   판이 끝나 결과 연출이 지나간 순간(_afterHand 타이머) 자리를 옮긴다 — 게임은 멈추지 않는다(대기실·준비 다시 누르기 없음).
     *   판이 없으면(결과 연출 중이 아니면) 바로. 칩·카드·앉은 순서·딜러 차례는 그대로이고 자리 번호만 새 배치로(sizeMap).
     *   줄이기(11→9)는 앉은 자리(올인으로 잡아 둔 자리 포함)가 새 인원 이하일 때만, 기다리는 동안은 새 인원까지만 앉는다.
     *   지금 인원으로 다시 보내면 기다리던 변경을 취소한다
     */
    setSize(order) {
        const o = verifySize(order, this.consoleKey, this.clock.now());
        const room = this.rooms.get(o.roomId);
        if (!room) return { found: false };
        if (room.rules.mode === 'sng') throw new TableError('sng', 'not in a sit & go');   // [SNG_0_10_92]
        const cur = room.rules.maxPlayers;
        if (o.size === cur) {
            if (!room.sizeNext) return { found: true, applied: true, same: true };
            room.sizeNext = 0;
            this._broadcast(room, 'resize', { cancelled: true, size: cur });
            return { found: true, applied: false, cancelled: true };
        }
        if (o.prev !== cur) throw new TableError('size', 'table size changed — reload');
        if (room.closing) throw new TableError('closed', 'table is closing');
        if ((room.rules.game === 'plo5' && o.size > 8) || ![9, 11].includes(cur)) throw new TableError('size', 'this table size cannot change');
        const used = room.seats.filter(Boolean).length;
        if (used > o.size) throw new TableError('size', `too many seated (${used}) for ${o.size} seats`);
        if (room.sizeNext === o.size) return { found: true, applied: false, pending: true };
        room.sizeNext = o.size;
        const wait = room.hand ? -1 : Math.max(0, (room.resumeAt || 0) - this.clock.now());
        if (wait === 0) { this._applySize(room); return { found: true, applied: true }; }
        // 판이 끝나면 _afterHand 가, 결과 연출 중이면 연출이 끝날 때 옮긴다
        if (wait > 0) this.clock.setTimeout(() => { if (room.sizeNext && !room.hand) this._applySize(room); }, wait);
        this._broadcast(room, 'resize', { pending: true, size: o.size, prev: cur });
        return { found: true, applied: false, pending: true };
    }

    _applySize(room) {
        const size = room.sizeNext, prev = room.rules.maxPlayers;
        room.sizeNext = 0;
        if (!size || size === prev || room.hand || room.closing) return false;
        const occupied = [];
        room.seats.forEach((x, i) => { if (x) occupied.push(i); });
        if (occupied.length > size) {   // 기다리는 사이 앉은 사람이 늘었다(막아 두었지만 혹시) — 이번 변경은 하지 않는다
            this._broadcast(room, 'resize', { failed: true, size: prev, want: size });
            return false;
        }
        const map = sizeMap(occupied, prev, size);
        const seats = new Array(size).fill(null);
        for (const i of occupied) {
            const s = room.seats[i], to = map[i];
            seats[to] = s;
            s.seat = to;
            this.tokens.set(s.token, { room, seat: to });
            for (const x of s.tips || []) if (Number.isInteger(x.toSeat) && map[x.toSeat] !== undefined) x.toSeat = map[x.toSeat];
        }
        // 딜러 차례 — 다음 판 딜러는 「지난 딜러 다음 사람」이다. 지난 딜러 자리가 비었으면 그다음 사람 바로 앞으로
        if (room.dealer !== null && room.dealer !== undefined) {
            if (map[room.dealer] !== undefined) room.dealer = map[room.dealer];
            else if (occupied.length) {
                const nxt = occupied.find((i) => i > room.dealer) ?? occupied[0];
                room.dealer = (map[nxt] - 1 + size) % size;
            } else room.dealer = null;
        }
        room.seats = seats;
        room.rules = { ...room.rules, maxPlayers: size };
        room.showable = null;   // 지난 판 카드 보여 주기는 결과 연출과 함께 끝났다
        const moves = occupied.map((i) => [i, map[i]]);
        if (this.store) {
            // 'prev' 는 사슬 칸(앞 줄 해시)이라 옛 인원은 from 으로
            try { this.store.appendEvent('size', { roomId: room.id, tableId: room.tableId, size, from: prev, moves }); }
            catch (e) { console.error('[TABLE] size log failed:', e && e.message); }
        }
        this._broadcast(room, 'resize', { size, prev, moves, seats: seats.map((x) => (x ? this._publicSeat(room, x) : null)) });
        for (const s of seats) if (s) this._send(s, 'moved', { seat: s.seat });
        if (room.gate) this._broadcastGate(room);
        return true;
    }

    /** [AVATAR_LIVE_0_10_32] 게임 중 프로필 그림 바꾸기(콘솔 서명) — 그 좌석표로 앉은 자리 그림만 바꾸고 모두에게 알린다 */
    setAvatar(order) {
        const { tid, avatar } = verifyAvatar(order, this.consoleKey, this.clock.now());
        for (const room of this.rooms.values()) {
            const s = room.seats.find((x) => x && x.tid === tid);
            if (!s) continue;
            s.avatar = avatar;
            this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
            return { found: true };
        }
        return { found: false };
    }

    kick(order) {
        const { tid } = verifyKick(order, this.consoleKey, this.clock.now());
        for (const room of this.rooms.values()) {
            const s = room.seats.find((x) => x && x.tid === tid);
            if (!s) continue;
            if (room.rules.mode === 'sng') throw new TableError('sng', 'no kick in a sit & go');   // [SNG_0_10_92] 운영 서버가 참가자를 빼 순위를 흔들 수 없다
            if (room.hand && room.hand.seats.includes(s.seat)) { s.kicked = true; return { found: true, pending: true }; }
            this._leave(room, s, 'kicked');
            return { found: true, pending: false };
        }
        return { found: false, pending: false };
    }

    _leave(room, s, reason) {
        // [SNG_0_10_92] 싯앤고 — 나가기·끊김은 화면을 닫을 뿐, 자리·칩은 남고 블라인드가 계속 빠진다(테이블이 닫힐 때만 일어난다)
        if (room.rules.mode === 'sng' && !String(reason).startsWith('table-')) {
            for (const c of [...s.clients]) c.end();
            s.clients.clear();
            this._sngGoneTurn(room, s);   // [SNG_0_10_93] 내 차례 도중 나갔으면 남은 차례도 5초까지만
            return { ok: true, stays: true };
        }
        if (s.held) { this._release(room, s, reason); return { ok: true }; }   // [REBUY_0_10_1] 이미 정산한 자리
        const h = room.hand;
        const inHand = h && h.seats.includes(s.seat);
        s.leaveReason = s.leaveReason || reason;
        if (inHand) {
            s.leaving = true;
            const p = this._core(h).seats.get(s.seat);
            if (p && !p.isFolded && !p.isAllIn) {
                const r = this.engine.call('act', { handId: h.handId, entry: { k: 'leave', seat: s.seat, reason } });
                if (r.ok) this._afterAction(room, s.seat, r.res, 'leave');
            }
            this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
            return { ok: true, pending: true };   // 판이 끝나면 정산
        }
        this._unseat(room, s, reason);
        return { ok: true };
    }

    // ------------------------------------------------------------ 판 진행

    /**
     * 다음 판에 들 좌석 — 키를 등록했고, 이번 씨앗 약속(room.seedCommit)에 자기 무작위 값을 냈다.
     * 덱은 TEE 의 씨앗 + 판에 든 모든 회원의 무작위 값으로 섞인다(cards.shuffleKey). 값을 내지 않은 좌석은 그 판을 쉰다.
     */
    _eligible(room) {
        // [SNG_0_10_92] 싯앤고 — 칩이 있는 자리는 모두 판에 든다(키·무작위 값이 없어도 — 엔진은 봉투 없이 카드를 두고, 차례는 체크/폴드)
        if (room.rules.mode === 'sng') return room.seats.filter((s) => s && !s.held && s.stack > 0);
        return room.seats.filter((s) => s && s.keys && s.entropyFor === room.seedCommit && !s.sitout && !s.leaving && s.stack > 0 && !s.choosing);   // [SEAT_CHOOSE_0_10_26]
    }

    _maybeStart(room) {
        if (room.hand || room.closing) return;
        // [READY_SESSION_0_10_6] 준비 게이트 — 모두 준비해야 시작한다. 시작을 기다리는 동안 누가 준비를 풀면 멈춘다
        if (room.gate) this._autoGate(room);   // [AUTO_START_0_10_100]
        if (room.gate && room.rules.mode === 'sng') this._sngArmGrace(room);   // [SNG_READY_0_10_104]
        if (room.gate && !this._gateReady(room)) {
            if (room.startTimer) { this.clock.clearTimeout(room.startTimer); room.startTimer = null; room.startAt = 0; this._broadcastGate(room); }
            return;
        }
        if (room.startTimer) return;
        // [RESULT_HOLD_0_10_25] 지난 판 결과 연출(올인 런아웃·카드 공개·승자) 동안은 시작하지 않는다 — 종전엔 그 사이에 무작위 값·좌석·자리 비움 등이
        //   _maybeStart 를 부르면 3초 뒤 바로 다음 판이 시작돼 승자 연출이 잘렸다. 연출이 끝나는 때(_afterHand 의 타이머)가 다시 부른다
        //   [RESULT_HOLD_FIX_0_10_25] Node 타이머는 Date.now() 보다 1ms 먼저 울리는 일이 잦다(약 15%) — 그때 그냥 돌아가면 아무도 다시 부르지 않아
        //   판이 영영 시작되지 않았다(「게임이 끝났는데 시작을 안 한다」). 남은 시간 뒤에 스스로 다시 부른다
        if (room.rules.mode === 'sng' && !this._sngCanStart(room)) return;   // [SNG_0_10_92]
        const wait = room.resumeAt ? room.resumeAt - this.clock.now() : 0;
        if (wait > 0) {
            if (!room.resumeTimer) room.resumeTimer = this.clock.setTimeout(() => { room.resumeTimer = null; this._maybeStart(room); }, wait + 5);
            return;
        }
        if (this._eligible(room).length < 2) return;
        room.startAt = this.clock.now() + START_DELAY_MS;
        room.startTimer = this.clock.setTimeout(() => { room.startTimer = null; room.startAt = 0; this._startHand(room); }, START_DELAY_MS);
        if (room.gate) this._broadcastGate(room);   // 화면이 「곧 시작」을 센다
    }

    // ------------------------------------------------------------ 준비 게이트 · 게임 시간 [READY_SESSION_0_10_6]

    /** 준비 게이트에 드는 자리 — 칩이 있고 일어나는 중이 아닌 자리(올인으로 잡아 둔 자리는 빠진다) */
    _gatePlayers(room) {
        return room.seats.filter((s) => s && !s.held && !s.leaving && !s.sitout && s.stack > 0 && (!s.choosing || s.reseat));   // [RESEAT_0_10_27] 게임 시간이 끝나 다시 고르는 사람은 기다린다 · [SEAT_CHOOSE_0_10_26] 자리를 고르는 중이면 준비 목록에 아직 없다   // [AWAY_0_10_16] 자리 비움은 대기실 준비에서 뺀다
    }

    /** 2명 이상이 모두 준비했고, 모두 이번 판에 들 수 있다(키·무작위 값) */
    _gateReady(room) {
        if (room.rules.mode === 'sng') return this._sngGateReady(room);   // [SNG_READY_0_10_104]
        if (this._paidExpired(room)) return false;   // [ROOM_TIME_0_10_147] 이용 시간이 끝났다 — 방장이 연장할 때까지
        const g = this._gatePlayers(room);
        if (g.length >= 2 && g.every((s) => s.ready && s.keys && s.entropyFor === room.seedCommit)) return true;
        return !!room.autoGo && this._autoReady(room) >= AUTO_START_READY;   // [AUTO_START_0_10_100] 30초가 지났다 — 준비한 사람이 아직 6명 이상이면
    }

    /** [AUTO_START_0_10_100] 준비했고 이번 판에 들 수 있는(키·무작위 값) 자리 수 */
    _autoReady(room) {
        return this._gatePlayers(room).filter((s) => s.ready && s.keys && s.entropyFor === room.seedCommit).length;
    }

    /**
     * [AUTO_START_0_10_100] 대기실 자동 시작 — 준비한 사람이 AUTO_START_READY 명 이상이면 AUTO_START_MS 를 잰다(모두 준비하면 종전대로 바로).
     *   재는 동안 준비가 그 아래로 줄면 멈추고 다시 6명이 되면 처음부터. 시간이 다 되면 autoGo — 준비하지 않은 자리도 함께 판에 든다(_eligible).
     *   게이트가 닫히거나(판 시작) 다시 열리면(_rearmGate) 지운다
     */
    _autoGate(room) {
        if (room.rules.mode === 'sng' || !room.gate) return this._autoClear(room);
        const n = this._autoReady(room);
        const all = this._gatePlayers(room).length;
        if (n >= AUTO_START_READY && n < all) {
            if (!room.autoTimer && !room.autoGo) {
                room.autoAt = this.clock.now() + AUTO_START_MS;
                room.autoTimer = this.clock.setTimeout(() => {
                    room.autoTimer = null;
                    if (!room.gate || room.hand || room.closing) return;
                    room.autoGo = true;
                    this._broadcastGate(room);
                    this._maybeStart(room);
                }, AUTO_START_MS);
                this._broadcastGate(room);
            }
        } else if (room.autoTimer || room.autoGo) {
            // 6명 아래로 줄었거나(다시 처음부터) 모두 준비했다(종전 시작 길)
            this._autoClear(room);
            this._broadcastGate(room);
        }
    }

    _autoClear(room) {
        if (room.autoTimer) { this.clock.clearTimeout(room.autoTimer); room.autoTimer = null; }
        room.autoAt = 0; room.autoGo = false;
    }

    /**
     * [SEAT_CHOOSE_0_10_26] 들어온 회원이 테이블의 빈자리를 고른다 — 고르는 중(choosing)일 때만, 판에 든 적이 없을 때만.
     * 지금 자리를 고르면 그대로 앉는다. 자리 번호만 바뀐다 — 칩·카드·판과 무관(아직 어느 판에도 들지 않았다).
     * 이미 판을 친 자리는 옮길 수 없다(블라인드 피하기 막음) — 게임 시간이 끝난 뒤 다음 게임의 첫 판 전만 예외(_openReseat)
     */
    _sit(room, s, m) {
        if (!s.choosing) throw new TableError('sit', 'seat already chosen');
        const to = Number(m && m.seat);
        if (!Number.isInteger(to) || to < 0 || to >= room.rules.maxPlayers) throw new TableError('sit', 'bad seat');
        if (to !== s.seat) {
            const other = room.seats[to];
            // [RESEAT_0_10_27] 둘 다 다시 고르는 중이면 그 자리는 아직 빈자리다 — 먼저 고른 사람이 앉고, 상대의 임시 자리만 맞바꾼다
            // [PICK_OPEN_0_10_35] 막 들어와 자리를 고르는 중인 사람의 임시 자리도 빈자리다(그 사람은 아직 앉지 않았다) — 종전엔 「앉은 것처럼」 막혔다
            if (other && !other.choosing) throw new TableError('sit', 'seat is taken');
            const from = s.seat;
            room.seats[from] = other || null;
            if (other) { other.seat = from; this.tokens.set(other.token, { room, seat: from }); this._send(other, 'moved', { seat: from }); }
            room.seats[to] = s;
            s.seat = to;
            this.tokens.set(s.token, { room, seat: to });
            this._send(s, 'moved', { seat: to });   // 같은 회원의 다른 탭도 자기 자리를 안다
            this._broadcast(room, 'seat', { seat: other ? this._publicSeat(room, other) : { seat: from, empty: true } });
        }
        s.choosing = false;
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        this._broadcastGate(room);
        this._maybeStart(room);
        return { ok: true, seat: s.seat };
    }

    /**
     * [SEAT_REPICK_0_10_26] 대기실에서 「자리 바꾸기」 — 들어와서 자리를 고른 회원이 아직 어느 판에도 들지 않았을 때만 다시 고르는 중으로.
     * 준비는 풀린다. 판을 한 번이라도 친 자리는 바꿀 수 없다(블라인드 피하기 막음)
     */
    _repick(room, s) {
        if (s.reseat ? !room.gate : (!s.pickable || s.dealt)) throw new TableError('sit', 'seat can no longer be changed');
        if (room.hand && room.hand.seats.includes(s.seat)) throw new TableError('sit', 'in a hand');
        if (s.choosing) return { ok: true, seat: s.seat };
        s.choosing = true; s.ready = false;
        if (room.startTimer && room.gate) { this.clock.clearTimeout(room.startTimer); room.startTimer = null; room.startAt = 0; }
        this.clock.setTimeout(() => { if (room.seats[s.seat] === s && s.choosing) this._sit(room, s, { seat: s.seat }); }, PICK_SEAT_MS);
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        this._broadcastGate(room);
        this._maybeStart(room);
        return { ok: true, seat: s.seat };
    }

    /**
     * [RESEAT_0_10_27] 게임 시간이 끝나 대기실로 돌아왔다 — 앉기 전처럼 모두 자리를 다시 고른다(칩·정산·버튼 순서는 그대로).
     * 판과 판 사이, 모두가 다시 준비하기 전이라 치던 게임의 블라인드를 피하는 데 쓸 수 없다. 90초 안에 안 고르면 예전 자리 그대로.
     * 자리 비움·연결이 끊긴 자리는 그대로 두고, 돌아오면 대기실에서 「자리 바꾸기」로 고를 수 있다
     */
    _openReseat(room) {
        if (!room.gate || room.hand || room.closing || !room.reseatDue) return;
        room.reseatDue = false;
        if (room.startTimer) { this.clock.clearTimeout(room.startTimer); room.startTimer = null; room.startAt = 0; }
        this._broadcast(room, 'reseat', {});
        for (const s of room.seats) {
            if (!s || s.held || s.leaving) continue;
            s.reseat = true; s.ready = false;
            s.choosing = !s.sitout && s.clients.size > 0;
            if (s.choosing) this.clock.setTimeout(() => { if (room.seats[s.seat] === s && s.choosing) this._sit(room, s, { seat: s.seat }); }, PICK_SEAT_MS);
            this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        }
        this._broadcastGate(room);
    }

    /** 「준비 완료」/「준비 취소」 — 게이트가 열려 있을 때만. 칩·카드와 무관해 좌석 토큰만으로 된다 */
    _ready(room, s, m) {
        if (!room.gate) return { ok: true, gate: false };
        if (s.held || s.leaving || !(s.stack > 0)) throw new TableError('ready', 'this seat cannot play now');
        if (s.choosing) throw new TableError('ready', 'choose a seat first');   // [SEAT_CHOOSE_0_10_26]
        s.ready = m.on !== false;
        if (s.ready) { this._clearAway(s); s.timeouts = 0; }
        this._broadcastGate(room);
        this._maybeStart(room);
        return { ok: true, ready: s.ready };
    }

    _gateInfo(room, delayMs = 0) {
        if (!room.gate) return { active: false };
        const players = this._gatePlayers(room).map((s) => ({ seat: s.seat, nickname: s.nickname, ready: !!s.ready }));
        return {
            active: true, players, total: players.length, ready: players.filter((x) => x.ready).length, need: 2,
            sessionMin: room.rules.sessionMin || 0, startsAt: room.startTimer ? room.startAt : 0, serverNow: this.clock.now(), delayMs,
            autoNeed: AUTO_START_READY, autoAt: room.autoTimer ? room.autoAt : 0, autoGo: !!room.autoGo,   // [AUTO_START_0_10_100]
            ...(room.paid ? { paid: this._paidInfo(room) } : {}),   // [ROOM_TIME_0_10_147]
            ...(room.rules.mode === 'sng' ? { sng: { expect: room.rules.sng.expect || room.rules.sng.entrants, joined: room.sng.players.size,
                startAt: room.rules.sng.startAt, graceAt: room.rules.sng.startAt + SNG_READY_GRACE_MS } } : {}),   // [SNG_READY_0_10_104]
        };
    }

    _broadcastGate(room, delayMs = 0) {
        this._broadcast(room, 'gate', this._gateInfo(room, delayMs));
    }

    /** 준비 게이트로 돌아간다 — 모두 다시 「준비 완료」를 눌러야 다음 판이 시작된다(자리·칩은 그대로) */
    _rearmGate(room, delayMs = 0) {
        room.gate = true;
        // [BOMB_OUT_0_10_74] 붐팟 도중 칠 사람이 모자라 대기실로 — 반대해 빠졌던 자리도 다시 준비할 수 있게 풀고 붐팟은 접는다
        if (this._bombOutRelease(room) && room.session) { room.session.bomb = false; room.session.bombOut = null; }
        if (room.startTimer) { this.clock.clearTimeout(room.startTimer); room.startTimer = null; room.startAt = 0; }
        this._autoClear(room);   // [AUTO_START_0_10_100]
        for (const s of room.seats) if (s) s.ready = false;
        this._broadcastGate(room, delayMs);
    }

    /** 자리가 바뀌었다(나감·비움) — 판을 칠 사람이 2명 아래면 게이트로, 게이트면 목록을 새로 알리고 시작을 다시 본다 */
    _seatsChanged(room) {
        if (room.closing || room.settling) return;
        if (room.rules.mode === 'sng') { if (room.gate) this._broadcastGate(room); this._maybeStart(room); return; }   // [SNG_0_10_92] · [SNG_READY_0_10_104] 첫 판 전 대기실이면 목록을 새로
        // [RESULT_HOLD_0_10_25] 결과 연출 중이면 대기실도 연출이 끝난 뒤에 띄운다
        if (!room.hand && !room.gate && this._gatePlayers(room).length < 2) this._rearmGate(room, Math.max(0, (room.resumeAt || 0) - this.clock.now()));
        else if (room.gate) this._broadcastGate(room);
        if (room.gate) this._maybeStart(room);
    }

    _sessionInfo(room) {
        const min = room.rules.sessionMin || 0;
        if (!min) return null;
        const ss = room.session;
        return {
            minutes: min, phase: !ss ? 'idle' : ss.finalLeft === null ? 'running' : 'final',
            startedAt: ss ? ss.startedAt : 0, endsAt: ss ? ss.endsAt : 0, serverNow: this.clock.now(),
            finalTotal: (ss && ss.finalTotal) || SESSION_FINAL_HANDS, finalNo: ss ? ss.finalNo : 0, finalLeft: ss ? ss.finalLeft : null, warnMs: FINAL_WARN_MS,
            // [BOMB_POT_0_10_31] 투표 — open(투표 중)·마감 시각, 결과(bomb: 붐팟으로 진행). 누가 무엇을 골랐는지는 보내지 않는다(내 표는 snapshot·명령 응답으로만)
            voteMs: BOMB_VOTE_MS, vote: ss && ss.vote ? { open: !!ss.vote.open, closesAt: ss.endsAt, tally: this._bombTally(room), ...(ss.vote.result ? { result: ss.vote.result } : {}) } : null,   // [BOMB_TICKER_0_10_40] tally
            bomb: !!(ss && ss.bomb),
            ...(room.paid ? { paid: this._paidInfo(room) } : {}),   // [ROOM_TIME_0_10_147]
        };
    }

    _broadcastSession(room, event) {
        const info = this._sessionInfo(room);
        if (info) this._broadcast(room, 'session', { ...info, event });
    }

    _clearSessionTimers(room) {
        for (const x of room.sessionTimers) this.clock.clearTimeout(x);
        room.sessionTimers = [];
    }

    /** 판이 시작될 때 — 첫 판이면 게임 시간을 잰다. 마지막 판 차례면 하나를 쓴다 */
    _sessionOnHandStart(room) {
        const min = room.rules.sessionMin || 0;
        if (!min) return;
        const now = this.clock.now();
        if (!room.session) {
            let ms = min * 60000;
            if (room.paid) {   // [ROOM_TIME_0_10_147] 시간제 방 — 첫 판이 이용 시간 시작, 게임 시간 = 남은 이용 시간
                if (!room.paid.start) room.paid.start = now;
                ms = Math.max(0, this._paidDeadline(room) - now);
            }
            room.session = { startedAt: now, endsAt: now + ms, finalLeft: null, finalNo: 0, warned: ms <= FINAL_WARN_MS };
            // [WASH_FIRST_0_10_95] 첫 게임 시간 전(대기실)에 한 워싱은 첫 게임 시간 몫 — 종전엔 'none' 열쇠라 첫 타임에 한 번 더 됐다
            if (!room.lastSessionStart) {
                const k = 's' + now;
                if (room.washUsed) for (const [id, v] of room.washUsed) if (v === 'none') room.washUsed.set(id, k);
                for (const x of room.seats) if (x && x.washAsk && x.washAsk.key === 'none') x.washAsk.key = k;
            }
            room.lastSessionStart = now;   // [WASH_0_10_94] 워싱 한 번은 이 게임 시간 기준(끝난 뒤 대기실도 같은 타임)
            this._clearSessionTimers(room);
            if (ms > FINAL_WARN_MS) room.sessionTimers.push(this.clock.setTimeout(() => this._sessionWarn(room), ms - FINAL_WARN_MS));
            room.sessionTimers.push(this.clock.setTimeout(() => this._bombVoteOpen(room), Math.max(0, ms - BOMB_VOTE_MS)));   // [BOMB_POT_0_10_31]
            room.sessionTimers.push(this.clock.setTimeout(() => this._sessionTimeUp(room), ms));
            this._broadcastSession(room, 'start');
            this._sessionLog(room, 'start');   // [SESSION_LOG_0_10_45]
            return;
        }
        const ss = room.session;
        if (ss.finalLeft !== null && ss.finalLeft > 0) {
            ss.finalNo = (ss.finalTotal || SESSION_FINAL_HANDS) - ss.finalLeft + 1;
            ss.finalLeft -= 1;
            this._broadcastSession(room, 'final-hand');
        }
    }

    /**
     * [SESSION_LOG_0_10_45] 게임 시간 시작·끝을 사슬에 남긴다(시각·분만 — 칩·카드 없음). 콘솔이 관리자 「방 정산」을 타임별로 나눠 보여 준다.
     * reason: 'done'(마지막 판까지 끝) · 'close'(도중에 테이블이 닫힘)
     */
    _sessionLog(room, event, reason) {
        const ss = room.session;
        if (!ss || !this.store) return;
        try {
            this.store.appendEvent('session', { roomId: room.id, tableId: room.tableId, event, startedAt: ss.startedAt, endsAt: ss.endsAt,
                minutes: room.rules.sessionMin || 0, ...(reason ? { reason } : {}),
                ...(room.paid ? { paidStart: room.paid.start, paidMin: room.paid.min } : {}) });   // [ROOM_TIME_0_10_147] 콘솔이 이용 시간 시작 시각을 적는다
        } catch (e) { console.error('[TABLE] session log failed:', e && e.message); }
    }

    /** 끝나기 3분 전 — 「곧 마지막 3판」 안내 */
    _sessionWarn(room) {
        const ss = room.session;
        if (!ss || ss.warned || ss.finalLeft !== null || this.rooms.get(room.id) !== room) return;
        ss.warned = true;
        this._broadcastSession(room, 'warn');
    }

    /** 시간이 다 됐다 — 지금 치는 판은 마저 치고, 다음 판부터 마지막 3판(붐팟이면 앉은 인원수만큼 한 바퀴) */
    _sessionTimeUp(room) {
        const ss = room.session;
        if (!ss || ss.finalLeft !== null || this.rooms.get(room.id) !== room) return;
        this._bombVoteClose(room);   // [BOMB_POT_0_10_31] 시간이 끝나는 순간 센다 — 결과가 time-up 과 함께 간다
        // [BOMB_ORBIT_0_10_49] 붐팟이 정해지면 마지막 판 수 = 지금 칩을 들고 앉아 있는 인원(한 바퀴, 운영 요청 11-27 — 종전 3판). 아니면 3판
        const live = room.seats.filter((x) => x && !x.held && !x.leaving && x.stack > 0);
        // [BOMB_OUT_0_10_74] 반대한 회원은 붐팟 판에 들지 않는다 — 붐팟이 시작될 때 자리 비움(_startHand), 게임 시간이 끝나면 풀린다(운영 요청 11-28).
        //   한 바퀴 = 반대하지 않은 인원. 그 인원이 2명 아래면 붐팟 없이 마지막 3판
        if (ss.bomb) {
            const no = new Set();
            for (const [odc, x] of ss.vote.votes) if (x === 'no') no.add(odc);
            const players = live.filter((x) => !no.has(x.odcId) && !x.sitout).length;
            if (players < 2) { ss.bomb = false; ss.vote.result = { ...ss.vote.result, bomb: false, short: true }; }
            else { ss.bombOut = new Set(live.filter((x) => no.has(x.odcId)).map((x) => x.odcId)); ss.finalTotal = Math.max(2, players); }
        }
        if (!ss.bomb) ss.finalTotal = SESSION_FINAL_HANDS;
        ss.finalLeft = ss.finalTotal;
        ss.finalNo = 0;
        this._broadcastSession(room, 'time-up');
    }

    /** [BOMB_POT_0_10_31] 끝나기 5분 전 — 붐팟 투표를 연다 */
    _bombVoteOpen(room) {
        const ss = room.session;
        if (room.rules.game === 'badugi') return;   // [BADUGI_0_10_96]
        if (!ss || ss.vote || ss.finalLeft !== null || this.rooms.get(room.id) !== room) return;
        ss.vote = { open: true, votes: new Map(), result: null };
        this._broadcastSession(room, 'vote-open');
    }

    /** [BOMB_POT_0_10_31] 내 표 — 앉아 있는 회원만(관전 아님), 투표 중에만, 바꿀 수 있다. 회원 번호로 센다(자리를 옮겨도 한 표) */
    _bombVote(room, s, m) {
        const ss = room.session;
        if (!ss || !ss.vote || !ss.vote.open) throw new TableError('vote', 'no vote is open');
        const v = String(m.v || '');
        if (!BOMB_VOTES.includes(v)) throw new TableError('input', 'bad vote');
        ss.vote.votes.set(s.odcId, v);
        this._broadcast(room, 'bomb-tally', this._bombTally(room));   // [BOMB_TICKER_0_10_40] 지금 몇 대 몇 — 숫자만(누가 무엇에 냈는지는 보내지 않는다)
        return { ok: true, v };
    }

    /** [BOMB_TICKER_0_10_40] 지금 앉아 있는 회원 표만 센다(마감 때와 같은 기준) */
    _bombTally(room) {
        const ss = room.session, n = { yes: 0, no: 0, any: 0 };
        if (!ss || !ss.vote) return n;
        const seated = new Set(room.seats.filter((x) => x && !x.held && !x.leaving).map((x) => x.odcId));
        for (const [odc, x] of ss.vote.votes) if (seated.has(odc)) n[x] += 1;
        return n;
    }

    /** [BOMB_POT_0_10_31] 투표 마감 — 지금 앉아 있는 회원의 표만. 찬성 > 반대 면 붐팟 */
    _bombVoteClose(room) {
        const ss = room.session;
        if (!ss) return;
        if (!ss.vote) ss.vote = { open: false, votes: new Map(), result: null };
        const v = ss.vote;
        v.open = false;
        const seated = new Set(room.seats.filter((x) => x && !x.held && !x.leaving).map((x) => x.odcId));
        const n = { yes: 0, no: 0, any: 0 };
        for (const [odc, x] of v.votes) if (seated.has(odc)) n[x] += 1;
        ss.bomb = n.yes > n.no;
        v.result = { bomb: ss.bomb, yes: n.yes, no: n.no, any: n.any, voters: n.yes + n.no + n.any, seated: seated.size };
    }

    /** 마지막 판까지 끝났다 — 아무도 내보내지 않고 준비 게이트로 돌아간다. 다음 게임은 다시 모두 준비하면 새 게임 시간으로 */
    _endSession(room, delayMs, o = {}) {
        this._clearSessionTimers(room);
        this._sessionLog(room, 'end', o.reason === 'host' ? 'close' : 'done');   // [SESSION_LOG_0_10_45] 방장이 멈추면 「도중 종료」
        room.session = null;
        for (const k of [...this.owed.keys()]) if (k.startsWith(room.id + '|')) this.owed.delete(k);   // [REJOIN_SAME_0_10_36] 게임 시간이 끝났다 — 다음 게임은 새로
        this._broadcast(room, 'session', { ...this._sessionInfo(room), event: 'ended' });
        this._bombOutRelease(room);   // [BOMB_OUT_0_10_74] 붐팟에 빠졌던 자리 — 다음 게임은 다시 함께(대기실에서 준비)
        // [TB_RESET_0_10_29] 게임 시간이 끝나면 타임뱅크를 앉을 때 장수로 다시 채운다(운영 요청 11-26 — 2시간 방이면 2시간마다)
        for (const s of room.seats) if (s) s.timeBank = TIME_BANK_START;
        this._broadcast(room, 'timebank-reset', { left: TIME_BANK_START });
        this._rearmGate(room, delayMs);
        if (o.reseat === false) return;   // [STOP_NEXT_0_10_69] 방장 멈춤 — 자리는 그대로 대기실
        room.reseatDue = true;   // [RESEAT_0_10_27] 결과 연출이 끝나면 자리를 다시 고른다
        this.clock.setTimeout(() => this._openReseat(room), delayMs);
    }

    /** [BOMB_OUT_0_10_74] 붐팟에 반대한 자리 — 자리 비움으로(10분 나가기 없음, 「돌아왔어요」 안 됨). 이미 자리 비움인 자리는 그대로 */
    _bombOutApply(room) {
        const out = room.session && room.session.bombOut;
        if (!out) return;
        for (const s of room.seats) {
            if (!s || s.bombOut || s.sitout || s.leaving || s.held || !out.has(s.odcId)) continue;
            s.bombOut = true; s.sitout = true; s.awayUntil = 0; s.ready = false;
            this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        }
    }

    /** 붐팟에 빠졌던 자리를 되돌린다 — 되돌린 자리가 있으면 true */
    _bombOutRelease(room) {
        let n = 0;
        for (const s of room.seats) {
            if (!s || !s.bombOut) continue;
            s.bombOut = false; s.sitout = false; s.awayUntil = 0; s.timeouts = 0; n += 1;
            this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        }
        return n > 0;
    }

    // ------------------------------------------------------------ 싯앤고 [SNG_0_10_92]

    /**
     * 싯앤고 좌석표 — 처음 들어오는 회원(모집 인원 안, 리바인 시간이 끝나기 전)이거나, 칩 0 으로 리바인을 기다리는 자기 자리로 돌아오는 리바인.
     * 자리는 엔진이 빈자리 중에서 무작위로 정한다(좌석표의 자리·고르기는 쓰지 않는다). 탈락한 회원은 다시 앉지 못한다
     */
    _sngJoin(room, t, auth) {
        const g = room.sng, R = room.rules.sng, now = this.clock.now();
        if (g.ended) throw new TableError('sng', 'this sit & go has ended');
        const existing = room.seats.find((x) => x && x.odcId === t.player.odcId);
        let seat = -1, rebuy = false;
        if (existing) {
            if (!existing.held) throw new TableError('seat', 'player already at this table');
            seat = existing.seat; rebuy = true;
            this._sngDrop(room, existing);   // 리바인 — 기다리던 자리를 비우고 같은 자리에 새 좌석표로
        } else {
            if (g.out.some((o) => o.odcId === t.player.odcId)) throw new TableError('sng', 'eliminated from this sit & go');
            if (g.players.has(t.player.odcId)) throw new TableError('sng', 'already entered');
            if (g.players.size >= R.entrants) throw new TableError('full', 'sit & go is full');
            if (g.startedAt && now >= g.startedAt + R.rebuySec * 1000) throw new TableError('sng', 'late registration is closed');
            const empty = [];
            room.seats.forEach((x, i) => { if (!x) empty.push(i); });
            if (!empty.length) throw new TableError('full', 'table is full');
            seat = empty[crypto.randomInt(empty.length)];
        }
        let joinFp = null;
        try { const a = auth || {}; const fp = C.fingerprint(a.sig); if (C.verify(C.importPublicJwk(a.sig), C.msgJoin(t.tid, fp), a.proof)) joinFp = fp; } catch (_e) { /* 서명 없이 앉아도 된다 */ }
        const token = crypto.randomBytes(24).toString('base64url');
        const s = {
            seat, token, tid: t.tid, sessionId: t.player.sessionId, odcId: t.player.odcId,
            nickname: t.player.nickname, avatar: t.player.avatar, country: t.player.country || '', buyIn: t.buyIn, currency: t.currency, display: t.display,
            ...(t.player.rakePct !== undefined ? { rakePct: t.player.rakePct } : {}),   // [SEAT_RAKE_0_10_109] 이 회원의 레이크 %(파트너사이트 규정)
            stack: t.buyIn, rakePaid: 0, hands: 0, keys: false, sitout: false, timeouts: 0, leaving: false, boundFp: joinFp,
            rebuy: rebuy ? 'done' : null, held: false, unit: 0, bi: 0, biNew: 0, biAmt: 0, seatIn: t.buyIn, netBase: null,
            timeBank: TIME_BANK_START, emoteAt: 0, chatRate: { last: 0, start: 0, n: 0 }, sigJwk: null, tipN: 0, tipAt: 0, tips: [], raisingAt: 0, darkNext: false,
            clients: new Set(), joinedAt: now, ready: false, choosing: false, pickable: false, dealt: false,
        };
        if (this.store) this.store.appendEvent('seat-in', { tid: t.tid, roomId: room.id, tableId: room.tableId, sessionId: s.sessionId, odcId: s.odcId, buyIn: s.buyIn, currency: s.currency, mode: 'sng', ...(rebuy ? { rebuy: true } : {}) });
        this.usedTickets.add(t.tid);
        this.liveSessions.add(s.sessionId);
        room.seats[seat] = s;
        const pl = g.players.get(s.odcId);
        if (pl) { pl.rebuys += 1; pl.nickname = s.nickname; } else g.players.set(s.odcId, { nickname: s.nickname, rebuys: 0 });
        for (const w of [...room.watchers.values()]) if (w.guest && w.odcId === s.odcId) this._dropWatch(room, w);
        room.emptySince = null;
        this.tokens.set(token, { room, seat });
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        if (rebuy) this._broadcast(room, 'sng-rebuy', { seat, nickname: s.nickname, chips: s.stack });
        this._broadcastSng(room);
        if (room.gate) this._broadcastGate(room);   // [SNG_READY_0_10_104]
        this._maybeStart(room);
        return { token, roomId: room.id, tableId: room.tableId, seat, seedCommit: room.seedCommit, sng: true, ...(rebuy ? { rebuy: true } : {}) };
    }

    /** 시작해도 되나 — 시작 시각(좌석표 startAt)이 지났고 끝나지 않았다. 이른 시각이면 그때 다시 본다 */
    _sngCanStart(room) {
        const g = room.sng;
        if (g.ended) return false;
        if (g.startedAt) return true;
        if (room.gate) return true;   // [SNG_READY_0_10_104] 대기실이 이미 정했다(_sngGateReady) — 모두 준비했으면 시작 시각 전이라도
        const wait = room.rules.sng.startAt - this.clock.now();
        if (wait <= 0) return true;
        if (!g.startTimer) g.startTimer = this.clock.setTimeout(() => { g.startTimer = null; this._maybeStart(room); }, wait + 5);
        return false;
    }

    /** 첫 판 — 레벨 시계를 여기서부터 잰다. 사슬에 남긴다(누구나 레벨·리바인 마감을 다시 계산) */
    _sngStarted(room) {
        const g = room.sng, R = room.rules.sng;
        g.startedAt = this.clock.now();
        if (g.graceTimer) { this.clock.clearTimeout(g.graceTimer); g.graceTimer = null; }
        if (this.store) {
            try { this.store.appendEvent('sng-start', { roomId: room.id, tableId: room.tableId, startedAt: g.startedAt, rules: R, players: g.players.size }); }
            catch (e) { console.error('[TABLE] sng-start log failed:', e && e.message); }
        }
    }

    /**
     * [SNG_READY_0_10_104] 첫 판 전 대기실 — 참가 신청한 사람(expect)이 모두 들어와 모두 「준비 완료」면 시작.
     *   시작 시각 + 3분이 지나면 들어온 사람끼리(2명 이상, 준비 안 한 자리도 판에 든다 — 끊긴 자리처럼 블라인드를 내며 체크/폴드).
     *   늦게 온 사람은 종전대로 리바인 시간 안에 늦은 참가로 앉는다
     */
    _sngGateReady(room) {
        const list = this._gatePlayers(room), R = room.rules.sng;
        if (list.length < 2) return false;
        if (room.sng.players.size >= (R.expect || R.entrants) && list.every((s) => s.ready)) return true;
        return this.clock.now() >= R.startAt + SNG_READY_GRACE_MS;
    }

    _sngArmGrace(room) {
        const g = room.sng;
        if (g.graceTimer || g.startedAt || g.ended) return;
        const wait = room.rules.sng.startAt + SNG_READY_GRACE_MS - this.clock.now();
        if (wait > 0) g.graceTimer = this.clock.setTimeout(() => { g.graceTimer = null; if (room.gate) this._broadcastGate(room); this._maybeStart(room); }, wait + 5);
    }

    /**
     * [SNG_FORFEIT_0_10_104] 기권 — 첫 판 뒤에만. 지금 판에 들어 있으면 그 자리에서 폴드하고 판이 끝난 뒤, 아니면 바로 탈락
     *   (순위 = 그때 남은 자리 수 + 1, 칩은 판에서 빠진다 · 리바인 기다리던 자리도 바로 탈락). 탈락하면 화면이 닫히고 나갈 수 있다.
     *   다시 앉지 못한다(종전 탈락과 같다). 운영 서버는 부를 수 없다 — 그 회원의 좌석 토큰 명령만
     */
    _sngForfeit(room, s) {
        if (room.rules.mode !== 'sng') throw new TableError('sng', 'forfeit is only for a sit & go');
        const g = room.sng;
        if (g.ended) throw new TableError('sng', 'this sit & go has ended');
        if (!g.startedAt) throw new TableError('sng', 'the sit & go has not started yet');
        if (room.seats[s.seat] !== s) return { ok: true, out: true };
        const h = room.hand;
        if (h && h.seats.includes(s.seat) && !s.held) {
            if (!s.sngForfeit) {
                s.sngForfeit = true;
                const p = this._core(h).seats.get(s.seat);
                if (p && !p.isFolded && !p.isAllIn) {
                    const r = this.engine.call('act', { handId: h.handId, entry: { k: 'leave', seat: s.seat, reason: 'forfeit' } });
                    if (r.ok) this._afterAction(room, s.seat, r.res, 'leave');
                }
                if (room.seats[s.seat] === s) this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
            }
            return { ok: true, pending: !!room.hand };
        }
        this._sngOut(room, [{ s, start: s.stack }], 'forfeit');
        this._broadcastSng(room);
        if (!this._sngCheckEnd(room, 0)) this._maybeStart(room);
        return { ok: true, out: true };
    }

    _sngInfo(room) {
        const g = room.sng, R = room.rules.sng, now = this.clock.now();
        const lv = sngLevelAt(R, g.startedAt || now, now);
        return {
            startAt: R.startAt, startedAt: g.startedAt, serverNow: now, levelSec: R.levelSec, level: lv.level, sb: lv.sb, bb: lv.bb,
            nextAt: g.startedAt ? lv.nextAt : 0, next: { sb: lv.nextSb, bb: lv.nextBb },
            rebuySec: R.rebuySec, rebuyUntil: g.startedAt && R.rebuySec ? g.startedAt + R.rebuySec * 1000 : 0, rebuyWaitSec: R.rebuyWaitSec,
            startChips: R.startChips, entrants: R.entrants, joined: g.players.size,
            left: room.seats.filter(Boolean).length, rebuys: [...g.players.values()].reduce((a, x) => a + x.rebuys, 0),
            out: g.out.map((o) => ({ nickname: o.nickname, place: o.place, ...(o.tie > 1 ? { tie: o.tie } : {}) })),
            ended: g.ended, ...(g.result ? { result: g.result } : {}),
        };
    }

    /**
     * [SNG_0_10_93] 싯앤고 — 자기 차례 도중 화면이 모두 닫혔다: 그 차례 시계를 남은 시간과 5초 중 짧은 쪽으로(새 차례부터만 5초가 걸려
     * 나간 자리가 차례 시간을 다 쓰던 것). 판 기록·결정은 같다 — 시간 초과 체크/폴드가 일찍 올 뿐
     */
    _sngGoneTurn(room, s) {
        const h = room.hand;
        if (room.rules.mode !== 'sng' || !h || !h.timer || h.toAct !== s.seat || s.clients.size) return;
        const left = (h.deadline || 0) - this.clock.now();
        if (left <= SNG_GONE_TURN_MS) return;
        this.clock.clearTimeout(h.timer);
        const seat = h.toAct, q = h.q;
        h.deadline = this.clock.now() + SNG_GONE_TURN_MS;
        h.timer = this.clock.setTimeout(() => this._timeout(room, seat, q), SNG_GONE_TURN_MS);
        this._broadcast(room, 'turn', this._turnInfo(room));
    }

    _broadcastSng(room) {
        if (room.sng) this._broadcast(room, 'sng', this._sngInfo(room));
    }

    /**
     * 판이 끝난 뒤 — 칩 0 이 된 자리: 리바인 시간 안이면 rebuyWaitSec 동안 그 회원 몫으로 잡아 두고(리바인 좌석표를 기다림),
     * 지났으면 바로 탈락. 같은 판에 함께 나간 사람은 판 시작 칩이 많았던 사람이 위 순위(같으면 공동).
     * 남은 사람이 한 명이고 리바인을 기다리는 자리가 없으면 끝 — 엔진이 서명한 순위(sng-result)
     */
    _sngAfterHand(room, played, extraMs, stacksStart) {
        const g = room.sng, R = room.rules.sng, now = this.clock.now();
        // [SNG_FORFEIT_0_10_104] 이 판에서 기권한 자리 — 칩이 남아 있어도 먼저 탈락(같은 판에 칩 0 으로 나간 사람보다 아래 순위)
        const forf = room.seats.filter((s) => s && s.sngForfeit && !s.held);
        if (forf.length) this._sngOut(room, forf.map((s) => ({ s, start: s.stack })), 'forfeit');
        const busts = [];
        for (const s of room.seats) if (s && !s.held && played.includes(s.seat) && !(s.stack > 0)) busts.push({ s, start: stacksStart ? Number(stacksStart[s.seat]) || 0 : 0 });
        const pause = RESULT_PAUSE_MS + extraMs;
        room.resumeAt = now + pause;
        if (busts.length) {
            const open = R.rebuySec > 0 && g.startedAt && now < g.startedAt + R.rebuySec * 1000;
            if (open) {
                const until = now + R.rebuyWaitSec * 1000;
                for (const b of busts) this._sngHold(room, b.s, until);
                this.clock.setTimeout(() => this._sngExpire(room, busts), until - now);
            } else this._sngOut(room, busts);
            this._broadcastSng(room);
        }
        if (this._sngCheckEnd(room, pause)) return;
        this.clock.setTimeout(() => this._maybeStart(room), pause);
    }

    /** 칩 0 — 리바인을 기다린다. 이 좌석표는 칩 0 으로 닫는다(싯앤고 칩은 돈이 아니라 콘솔은 돈을 움직이지 않는다) */
    _sngHold(room, s, until) {
        this._settle({ roomId: room.id, tid: s.tid, sessionId: s.sessionId, odcId: s.odcId, buyIn: s.buyIn, currency: s.currency,
            cashOut: 0, rakePaid: 0, hands: s.hands, reason: 'busted', mode: 'sng' });
        this.liveSessions.delete(s.sessionId);
        s.held = true; s.sngWaitUntil = until; s.rebuy = null; s.tips = [];
        if (s.goneTimer) { this.clock.clearTimeout(s.goneTimer); s.goneTimer = null; }
        this._send(s, 'busted', { holdMs: until - this.clock.now(), sng: true, rebuy: true });
        this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
    }

    /** 리바인 기다림이 끝났다 — 그사이 리바인하지 않은 자리는 탈락(한 판에 함께 나간 사람은 한 묶음) */
    _sngExpire(room, group) {
        if (this.rooms.get(room.id) !== room || room.sng.ended) return;
        const still = group.filter((b) => room.seats[b.s.seat] === b.s && b.s.held);
        if (!still.length) return;
        this._sngOut(room, still);
        this._broadcastSng(room);
        if (!this._sngCheckEnd(room, 0)) this._maybeStart(room);
    }

    /** 탈락 — 순위 = 아직 남은 자리 수 + 1 부터. 판 시작 칩이 많았던 사람이 위, 같으면 같은 순위(tie = 함께 나눌 자리 수) */
    _sngOut(room, group, reason = 'eliminated') {
        const set = new Set(group.map((b) => b.s));
        const inCount = room.seats.filter((x) => x && !set.has(x)).length;
        const sorted = [...group].sort((a, b) => b.start - a.start);
        for (let i = 0; i < sorted.length;) {
            let j = i;
            while (j + 1 < sorted.length && sorted[j + 1].start === sorted[i].start) j++;
            for (let k = i; k <= j; k++) this._sngRemove(room, sorted[k].s, inCount + 1 + i, j - i + 1, reason);
            i = j + 1;
        }
    }

    _sngRemove(room, s, place, tie, reason = 'eliminated') {
        const g = room.sng;
        const fo = reason === 'forfeit' ? { forfeit: true } : {};   // [SNG_FORFEIT_0_10_104]
        if (!s.held) {   // 리바인 시간 뒤에 나갔다(또는 기권) — 이 좌석표를 칩 0 으로 닫는다(싯앤고 칩은 돈이 아니다)
            this._settle({ roomId: room.id, tid: s.tid, sessionId: s.sessionId, odcId: s.odcId, buyIn: s.buyIn, currency: s.currency,
                cashOut: 0, rakePaid: 0, hands: s.hands, reason, mode: 'sng' });
        }
        const o = { odcId: s.odcId, nickname: s.nickname, place, tie, seat: s.seat, at: this.clock.now(), ...fo };
        g.out.push(o);
        this._send(s, 'sng-out', { place, ...(tie > 1 ? { tie } : {}), ...fo });
        this._sngDrop(room, s);
        this._broadcast(room, 'sng-out', { seat: o.seat, nickname: o.nickname, place, ...(tie > 1 ? { tie } : {}), ...fo });
    }

    /** 자리를 비운다(정산은 이미 했다) — 리바인으로 바뀌거나 탈락 */
    _sngDrop(room, s) {
        if (s.goneTimer) { this.clock.clearTimeout(s.goneTimer); s.goneTimer = null; }
        if (s.holdTimer) { this.clock.clearTimeout(s.holdTimer); s.holdTimer = null; }
        room.seats[s.seat] = null;
        this.tokens.delete(s.token);
        this.liveSessions.delete(s.sessionId);
        for (const c of s.clients) c.end();
        this._broadcast(room, 'seat', { seat: { seat: s.seat, empty: true } });
    }

    /** 끝났나 — 칩을 가진 자리가 하나, 리바인을 기다리는 자리가 없다. 끝이면 서명한 순위를 사슬·콘솔에 내고 잠시 뒤 테이블을 닫는다 */
    _sngCheckEnd(room, delayMs) {
        const g = room.sng;
        if (!g.startedAt || g.ended || room.hand) return g.ended;
        const alive = room.seats.filter((x) => x && !x.held && x.stack > 0);
        const waiting = room.seats.filter((x) => x && x.held);
        if (alive.length > 1 || waiting.length) return false;
        g.ended = true; g.endedAt = this.clock.now();
        const places = [];
        if (alive[0]) places.push({ odcId: alive[0].odcId, nickname: alive[0].nickname, place: 1 });
        for (const o of [...g.out].sort((a, b) => a.place - b.place)) places.push({ odcId: o.odcId, nickname: o.nickname, place: o.place, ...(o.tie > 1 ? { tie: o.tie } : {}), ...(o.forfeit ? { forfeit: true } : {}) });
        const note = {
            v: 1, kind: 'sng-result', roomId: room.id, tableId: room.tableId, startedAt: g.startedAt, endedAt: g.endedAt,
            startChips: room.rules.sng.startChips, entries: g.players.size, rebuys: [...g.players.values()].reduce((a, x) => a + x.rebuys, 0),
            players: [...g.players].map(([odcId, x]) => ({ odcId, rebuys: x.rebuys })),
            places: places.map((p) => ({ odcId: p.odcId, place: p.place, ...(p.tie ? { tie: p.tie } : {}) })),
            hands: room.handNo, at: this.clock.now(), engineSigFp: this.engine.call('info').keys.sigFp,
        };
        const sig = this.engine.signNote(note);
        if (this.store) this.store.appendEvent('sng-result', { note, sig });
        this.outbox('sng-result', { note, sig });
        // [SNG_RESULT_POP_0_10_105] 화면 결과 창 — 기권한 사람 표시(공개 정보: 기권은 테이블에 이미 방송됐다). 서명 결과(note)는 그대로
        g.result = places.map((p) => ({ nickname: p.nickname, place: p.place, ...(p.tie ? { tie: p.tie } : {}), ...(p.forfeit ? { forfeit: true } : {}) }));
        this._broadcast(room, 'sng-end', { places: g.result });
        this._broadcastSng(room);
        this.clock.setTimeout(() => { if (this.rooms.get(room.id) === room) this._close(room, 'sng-end'); }, delayMs + SNG_CLOSE_MS);
        return true;
    }

    /** 시작 시각이 한참 지나도 2명이 안 모였다 — 취소 결과(순위 없음)를 내고 닫는다. 콘솔이 쿠폰을 돌려준다 */
    _sngCancel(room) {
        const g = room.sng;
        if (g.ended) return;
        g.ended = true; g.endedAt = this.clock.now();
        const note = { v: 1, kind: 'sng-result', roomId: room.id, tableId: room.tableId, cancelled: true, startedAt: 0, endedAt: g.endedAt,
            entries: g.players.size, players: [...g.players.keys()].map((odcId) => ({ odcId, rebuys: 0 })), places: [], at: this.clock.now(), engineSigFp: this.engine.call('info').keys.sigFp };
        const sig = this.engine.signNote(note);
        if (this.store) this.store.appendEvent('sng-result', { note, sig });
        this.outbox('sng-result', { note, sig });
        this._broadcast(room, 'sng-end', { cancelled: true, places: [] });
        this._close(room, 'sng-cancel');
    }

    _nextSeat(list, from) {
        const seats = list.map((s) => s.seat).sort((a, b) => a - b);
        return seats.find((x) => x > from) ?? seats[0];
    }

    _startHand(room) {
        room.showable = null;   // [SHOW_CARDS_0_10_9] 지난 판 카드 보여 주기는 다음 판이 시작되면 끝
        if (room.hand || room.closing) return;
        if (this._timeOver(room)) return this._close(room, 'time');
        if (room.gate && !this._gateReady(room)) { this._broadcastGate(room); return; }   // [READY_SESSION_0_10_6]
        const ssB = room.session;
        const bombVote = !!(ssB && ssB.bomb && ssB.finalLeft !== null && ssB.finalLeft > 0);
        if (bombVote && ssB.bombOut && ssB.bombOut.size) this._bombOutApply(room);   // [BOMB_OUT_0_10_74]
        let players = this._eligible(room);
        if (players.length < 2 && bombVote && this._bombOutRelease(room)) {
            // 찬성 쪽이 2명 아래로 줄었다 — 붐팟을 접고 모두 함께 남은 판을 친다
            ssB.bomb = false; ssB.bombOut = null;
            players = this._eligible(room);
        }
        if (players.length < 2) return;
        const sngMode = room.rules.mode === 'sng';
        // [SNG_0_10_92] 싯앤고 첫 판 딜러는 엔진이 무작위로(운영 서버가 고르지 못한다)
        const dealer = room.dealer === null ? players[sngMode ? crypto.randomInt(players.length) : 0].seat : this._nextSeat(players, room.dealer);
        const sb = players.length === 2 ? dealer : this._nextSeat(players, dealer);
        const bb = this._nextSeat(players, sb);
        room.dealer = dealer;
        room.handNo += 1;
        // [BOMB_POT_0_10_31] 투표로 붐팟이 정해졌고 지금이 마지막 판(시간이 끝난 뒤)이면 — 모두 10BB 앤티, 프리플랍 베팅 없음
        const bombAnte = room.rules.game !== 'badugi' && ((ssB && ssB.bomb && ssB.finalLeft !== null && ssB.finalLeft > 0) || room.bombLeft > 0) ? round3(room.rules.bb * BOMB_ANTE_BB) : 0;   // [BADUGI_0_10_96] 바둑이는 붐팟 없음
        if (room.bombLeft > 0) room.bombLeft -= 1;   // [BOMB_COUNT_0_10_69] 정한 판 수만큼
        // [SNG_0_10_92] 싯앤고 블라인드 = 첫 판 시각부터 잰 레벨(판 도중 레벨이 바뀌면 다음 판부터)
        const sngFirst = sngMode && !room.sng.startedAt;
        const lv = sngMode ? sngLevelAt(room.rules.sng, sngFirst ? this.clock.now() : room.sng.startedAt, this.clock.now()) : null;
        const r = this.engine.call('startHand', {
            tableId: room.tableId, handNo: room.handNo,
            seats: players.map((s) => ({ seat: s.seat, odcId: s.odcId, stack: s.stack })),
            dealer, sb, bb, smallBlind: lv ? lv.sb : room.rules.sb, bigBlind: lv ? lv.bb : room.rules.bb, peek: true,
            ...(lv ? { level: lv.level } : {}),
            rake: this._handRake(room, players), strictOrder: true, game: room.rules.game || 'holdem',   // [OMAHA_0_10_23] · [SEAT_RAKE_0_10_109]
            ...(bombAnte ? { bomb: bombAnte } : {}),
        });
        if (!r.ok) { this._broadcast(room, 'error', { error: r.error }); return; }
        room.seedCommit = r.nextSeedCommit;
        room.reseatDue = false;
        if (sngFirst) this._sngStarted(room);   // [SNG_0_10_92]
        if (sngMode) { room.sngLevel = lv; this._broadcastSng(room); }
        // [DEAL_HEAL_0_10_33] 자리 비움도 아니고 칩도 있는데 이번 판에서 빠진 자리 — 키 등록이나 무작위 값이 없어서다(접속이 잠깐 끊겨 실패하면
        //   화면이 다시 하지 않아 「다음 판」으로 계속 남았다). 그 화면에 지금 씨앗 약속을 알려 다시 내게 한다(키가 없으면 키부터)
        for (const x of room.seats) {
            if (!x || x.sitout || x.leaving || x.held || x.choosing || !(x.stack > 0) || players.includes(x)) continue;
            this._send(x, 'need-entropy', { seedCommit: room.seedCommit, keys: !!x.keys });
        }
        for (const p of room.seats) if (p && p.reseat) { p.reseat = false; p.choosing = false; this._broadcast(room, 'seat', { seat: this._publicSeat(room, p) }); }   // [RESEAT_0_10_27] 새 게임이 시작됐다
        for (const p of players) if (!p.dealt) { p.dealt = true; if (p.pickable) this._broadcast(room, 'seat', { seat: this._publicSeat(room, p) }); }   // [SEAT_REPICK_0_10_26] 판에 들었다 — 이제 자리를 못 바꾼다
        // [READY_SESSION_0_10_6] 게이트를 닫고 게임 시간을 잰다(첫 판) / 마지막 판이면 하나를 쓴다 — 화면이 판보다 먼저 알도록 판 알림 전에
        if (room.gate) { room.gate = false; this._autoClear(room); for (const x of room.seats) if (x) x.ready = false; this._broadcastGate(room); }   // [AUTO_START_0_10_100]
        this._sessionOnHandStart(room);
        const h = room.hand = {
            handId: r.handId, seats: players.map((s) => s.seat), dealer, sb, bb, q: r.turn, toAct: null, deadline: 0, timer: null,
            commitments: r.commitments, deckCommit: r.deckCommit, seedCommit: r.seedCommit, envelopes: r.envelopes,
            board: [], reveal: {}, stage: room.rules.game === 'badugi' ? 'bet1' : 'preflop',   // [BADUGI_0_10_96]
            ...(bombAnte ? { bomb: bombAnte, antes: r.antes || {} } : {}),   // [BOMB_POT_0_10_31]
        };
        for (const s of players) s.hands += 1;
        h.dark = players.filter((s) => s.darkNext).map((s) => s.seat);   // 인더다크 — 한 판짜리 예약을 쓴다
        for (const s of players) s.darkNext = false;
        this._broadcast(room, 'hand', this._publicHand(room));
        for (const s of players) this._send(s, 'hole', { handId: h.handId, envelope: r.envelopes[s.seat] || null });
        this._drive(room);
    }

    _core(h) {
        return this.engine.hands.get(h.handId).core;
    }

    /** 엔진 상태를 따라 다음 일을 한다 — 차례 주기, 보드, 런아웃, 끝 */
    _drive(room) {
        const h = room.hand;
        if (!h) return;
        const core = this._core(h);
        for (;;) {
            const st = core.status();
            if (st === 'continue') {
                // 차례 밖 퇴장처럼 차례가 그대로면 시간도 그대로
                if (h.timer && h.toAct === core.toAct() && h.q === core.turns) return;
                h.toAct = core.toAct();
                h.q = core.turns;
                const s = room.seats[core.toAct()];
                // [SNG_0_10_92] 싯앤고 — 화면이 없는 자리는 5초만, 키가 없는 자리(한 번도 안 들어옴)는 기다리지 않는다
                const sngGone = room.rules.mode === 'sng' && s && (!s.keys || !s.clients.size);
                const turnMs = sngGone ? (s.keys ? Math.min(SNG_GONE_TURN_MS, room.rules.turnSec * 1000) : 0) : room.rules.turnSec * 1000;
                h.deadline = this.clock.now() + turnMs;
                if (h.timer) this.clock.clearTimeout(h.timer);
                const seat = h.toAct, q = h.q;
                h.timer = this.clock.setTimeout(() => this._timeout(room, seat, q), turnMs);
                this._broadcast(room, 'turn', this._turnInfo(room));
                if (s && (s.leaving || s.sitout || (sngGone && !s.keys))) this._timeout(room, seat, q);   // 탈락이 정해진 좌석·자리 비움은 기다리지 않는다
                return;
            }
            if (st === 'advance') {
                // [BOMB_POT_0_10_31] 붐팟 — 카드를 나눈 뒤 BOMB POT 연출 동안 잠깐, 그다음 플랍(한 번만)
                if (h.bomb && h.stage === 'preflop' && !h.bombGo) {
                    h.bombGo = true;
                    this.clock.setTimeout(() => { if (room.hand === h) this._drive(room); }, BOMB_FLOP_DELAY_MS);
                    return;
                }
                const r = this.engine.call('board', { handId: h.handId });
                if (!r.ok) return this._abort(room, r.error);
                h.board.push(...r.cards); h.stage = r.stage;
                // [BET_PANEL_0_10_64] 새 라운드 — 이번 라운드 행동은 비우고 폴드·올인(판이 끝날 때까지 가는 상태)만 남긴다
                h.acts = Object.fromEntries(Object.entries(h.acts || {}).filter(([, a]) => a === 'FOLD' || a === 'ALL_IN'));
                this._broadcast(room, 'board', { handId: h.handId, stage: r.stage, cards: r.cards });
                continue;
            }
            if (st === 'runout') {
                const r = this.engine.call('runout', { handId: h.handId });
                if (!r.ok) return this._abort(room, r.error);
                Object.assign(h.reveal, r.holes || {});
                for (const x of r.stages || []) h.board.push(...x.cards);
                h.runout = { n: Object.keys(r.holes || {}).length, stages: (r.stages || []).length };   // [SHOWDOWN_SEQ_0_10_4] 연출 시간 계산용
                h.dark = [];   // [DARK_PEEK_0_10_11] 올인 런아웃이면 모두 패를 연다 — 다크도 끝(다시 들어온 화면도 같게)
                this._broadcast(room, 'runout', { handId: h.handId, holes: r.holes, stages: r.stages });
                continue;
            }
            return this._finish(room);
        }
    }

    _turnInfo(room) {
        const h = room.hand, core = this._core(h);
        const p = core.seats.get(h.toAct);
        // [BADUGI_0_10_96] 바꾸기 차례 — 칩 정보 없이 몇 번째 바꾸기인지만
        if (core.isDrawing()) return { handId: h.handId, seat: h.toAct, q: h.q, deadline: h.deadline, draw: core.drawNo, stage: core.stage, pot: core.pot, currentBet: 0 };
        const toCall = round3(Math.max(0, core.currentBet - p.currentBet));
        return {
            handId: h.handId, seat: h.toAct, q: h.q, deadline: h.deadline,
            toCall: Math.min(toCall, p.stack), minRaise: core.calculateMinRaise(), maxBet: round3(core.maxRaiseTo(p)),   // [OMAHA_0_10_23] 팟 리밋이면 팟 한도
            allIn: round3(p.stack + p.currentBet), potLimit: !!core.potLimit,
            ...(core.badugi ? { badugi: true, stage: core.stage, noRaise: core.noRaise.has(h.toAct) } : {}),   // [BADUGI_0_10_96] maxBet = 하프, 체크·콜한 사람은 올리기 없음
            ...(!core.badugi && !core.canRaise(p) ? { noRaise: true, shortAllIn: true } : {}),   // [SHORT_ALLIN_0_10_98] 모자란 올인 — 콜·폴드만
            pot: core.pot, currentBet: core.currentBet,
        };
    }

    _timeout(room, seat, q) {
        const h = room.hand;
        if (!h || h.toAct !== seat || h.q !== q) return;
        // 자기 차례에 시간 안에 행동하지 않았다 → 이번 판은 폴드, 자리는 그대로(다음 판에도 든다).
        //   연속 TIMEOUT_AWAY(2) 번이면 자리 비움 → 자리 비움 시간이 끝나도 안 돌아오면 나가기(정산). 직접 한 번 행동하면 횟수는 0(_act).
        //   연결이 끊긴 좌석은 방치가 아니다 — 체크할 수 있으면 체크, 아니면 폴드하고 횟수에 넣지 않는다(끊김 유예가 따로 정리).
        //   이전 게임 서버(TurnManager._applyTimeout)와 같은 정책이다. 일어날 좌석은 기다리지 않고 폴드
        const s = room.seats[seat];
        const leaving = !!(s && s.leaving);
        const sitout = !!(s && !leaving && s.sitout);   // [AWAY_0_10_16] 자리 비움 — 방치가 아니다(횟수에 넣지 않는다)
        const away = !!(s && !leaving && (!s.clients.size || sitout));
        const p = this._core(h).seats.get(seat);
        // [TIMEOUT_CHECK_0_10_74] 시간이 다 되면 — 체크할 수 있으면 체크, 낼 돈이 있으면 폴드(운영 요청 11-28, 종전: 방치면 늘 폴드). 연속 시간 초과 횟수는 그대로 센다
        // [BADUGI_0_10_96] 바꾸기 차례면 「안 바꿈」(운영 서버가 할 수 있는 바꾸기는 이것뿐)
        const drawing = this._core(h).isDrawing();
        const action = drawing ? 'DRAW' : p && this._core(h).currentBet <= p.currentBet ? 'CHECK' : 'FOLD';
        const r = this.engine.call('act', { handId: h.handId, entry: { k: 'host', seat, q, action, ...(drawing ? { discard: [] } : {}), reason: leaving ? (s.leaveReason || 'left') : sitout ? 'sitout' : away ? 'disconnected' : 'timeout' } });
        if (!r.ok) return this._abort(room, r.error);
        if (r.draw) this._drew(room, r.draw);
        // [TIMEOUT_AWAY_0_10_69] 연속 2번 시간 초과 → 자리 비움(다음 판부터 카드 없음). 자리 비움 시간(AWAY_MS)이 끝날 때까지 「돌아왔어요」가 없으면 나가기(정산, 이유 away)
        if (s && !leaving && !away && room.rules.mode !== 'sng' && ++s.timeouts >= TIMEOUT_AWAY && !s.held) {   // [SNG_0_10_92] 싯앤고는 자리 비움 없음
            s.timeouts = 0;
            this._awayOn(room, s);
            this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
            if (room.gate) this._broadcastGate(room);
        }
        this._afterAction(room, seat, r.res, 'host');
    }

    /**
     * [BADUGI_0_10_96] 카드를 바꿨다 — 바꾼 장수는 모두에게(action 의 amount), 바뀐 패는 그 자리에만 그 회원 키로 잠긴 봉투로.
     * 다시 접속한 화면도 지금 패를 받게 판의 봉투를 바꿔 둔다(snapshot)
     */
    _drew(room, d) {
        const h = room.hand;
        if (!h) return;
        h.envelopes[d.seat] = d.envelope;
        const s = room.seats[d.seat];
        if (s) this._send(s, 'hole', { handId: h.handId, envelope: d.envelope || null, draw: true });
    }

    _afterAction(room, seat, res, kind) {
        const h = room.hand;
        if (h.timer && h.toAct === seat) { this.clock.clearTimeout(h.timer); h.timer = null; }
        const core = this._core(h);
        const p = core.seats.get(seat);
        (h.acts || (h.acts = {}))[seat] = res.action;   // [BET_PANEL_0_10_64] 이번 라운드 마지막 행동(공개 정보) — 다시 접속해도 프로필 베팅판 글자가 맞게
        // [BD_DRAW_LOG_0_10_97] 바둑이 — 자리마다 아침·점심·저녁에 바꾼 장수(공개 정보: 모두가 DRAW 액션으로 이미 받는 숫자). 다시 접속해도 표시가 이어지게 판 상태에 둔다
        const drawNo = res.action === 'DRAW' && core.isDrawing() ? core.drawNo : 0;
        if (drawNo >= 1 && drawNo <= 3) { const d = (h.draws || (h.draws = {})); (d[seat] || (d[seat] = [null, null, null]))[drawNo - 1] = res.amount; }
        this._broadcast(room, 'action', { handId: h.handId, seat, kind, action: res.action, amount: res.amount, stack: p.stack, bet: p.currentBet, pot: core.pot, currentBet: core.currentBet, ...(drawNo ? { drawNo } : {}) });
        this._drive(room);
    }

    _finish(room) {
        const h = room.hand;
        if (h.timer) { this.clock.clearTimeout(h.timer); h.timer = null; }
        const f = this.engine.call('finish', { handId: h.handId });
        if (!f.ok) return this._abort(room, f.error);
        const rec = f.record;
        for (const seat of h.seats) {
            const s = room.seats[seat];
            if (s) s.stack = round3(rec.stacksEnd[seat]);
        }
        for (const x of (rec.result && rec.result.rake && rec.result.rake.perSeat) || []) {
            const s = room.seats[x.seat]; if (s) s.rakePaid = round3(s.rakePaid + x.fee);
        }
        this._broadcast(room, 'result', {
            handId: h.handId, type: f.type, holes: f.holes || null, board: f.board || null, peekBoard: f.peekBoard || null,
            result: f.result, stacks: rec.stacksEnd,
        });
        // [SHOW_CARDS_0_10_9] 폴드승 승자는 다음 판 전까지 자기 홀카드를 골라 보여 줄 수 있다(원본 왼쪽/둘 다/오른쪽).
        //   판은 이미 끝났고 서명된 판 기록(씨앗 포함)이 남은 뒤다 — 보여 줄 카드의 opening 만 만든다(화면이 카드 약속과 대조한다)
        // [SHOW_LOSER_0_10_72] 진 사람(폴드한 자리)도 보여 줄 수 있다(운영 요청 11-28) — 카드를 받은 자리 중 결과로 이미 열리지 않은 자리 모두.
        //   쇼다운이면 끝까지 간 패는 이미 열렸으니 폴드한 자리만, 폴드승이면 승자 + 폴드한 자리. 자리마다 한 번, 그 판 결과 뒤 다음 판 전까지
        room.showable = null;
        if (rec.holes) {
            const open = f.holes || {}, seats = {};
            // [BD_NO_WIN_SHOW_0_10_97] 바둑이 기권승(쇼다운 없음) — 이긴 사람은 카드를 보여 주지 않는다(사용자 요청 12-06). 폴드한 사람은 그대로
            const noShow = room.rules.game === 'badugi' && f.type === 'uncontested' && f.result ? Number(f.result.winner) : -1;
            for (const k of Object.keys(rec.holes)) {
                const seat = Number(k), who = room.seats[seat];
                if (!who || open[k] || seat === noShow || !Array.isArray(rec.holes[k]) || !rec.holes[k].length) continue;
                seats[seat] = { who, hole: rec.holes[k], shown: false };
            }
            if (Object.keys(seats).length) room.showable = { handId: h.handId, seed: rec.seed, deck: rec.deck, seats, until: this.clock.now() + RESULT_PAUSE_MS };
        }
        // 판이 끝난 뒤에만 기록을 콘솔로 — 원본은 TEE 사슬(Engine.onRecord 가 이미 남겼다)
        this.outbox('hand-record', { roomId: room.id, record: rec, sig: f.sig });
        room.hand = null;
        // [SHOWDOWN_SEQ_0_10_4] 카드를 순서대로 여는 동안은 다음 판을 시작하지 않는다
        // [SD_LOOK_0_10_52] 쇼다운은 카드를 확인할 시간 1초 더(운영 요청 11-27) — 화면 app.js 결과 걷기(SD_LOOK_MS)와 같은 값
        const sdMs = f.type === 'showdown'
            ? (h.runout ? showdownMs(h.runout.n, h.runout.stages) : showdownMs(Object.keys(f.holes || {}).length, null)) + SD_LOOK_MS : 0;
        this._afterHand(room, h.seats, sdMs, rec.stacksStart);
    }

    _abort(room, reason) {
        const h = room.hand;
        if (!h) return;
        if (h.timer) { this.clock.clearTimeout(h.timer); h.timer = null; }
        this.engine.call('abortHand', { handId: h.handId, reason: String(reason || 'aborted') });
        // 판 무효 — 스택은 판 전 그대로(room.seats[].stack 은 판이 끝날 때만 바뀐다)
        this._broadcast(room, 'aborted', { handId: h.handId, reason: String(reason || '') });
        room.hand = null;
        this._afterHand(room);
    }

    _afterHand(room, played = [], extraMs = 0, stacksStart = null) {
        if (room.rules.mode === 'sng') return this._sngAfterHand(room, played, extraMs, stacksStart);   // [SNG_0_10_92]
        for (const s of room.seats) if (s && s.topups && s.topups.length) this._applyTopups(room, s);   // [TOPUP_0_10_30] 판이 끝났다 — 기다리던 추가 바이인을 먼저(올인으로 0 이 됐어도 칩이 생겨 정산되지 않는다)
        this._settleTips(room);
        for (const s of room.seats) if (s && s.washAsk) this._applyWash(room, s);   // [WASH_0_10_94] 판이 끝난 그때 칩의 2/3
        room.settling = true;   // [READY_SESSION_0_10_6] 아래에서 한꺼번에 게이트를 본다(자리마다 따로 보지 않게)
        for (const s of room.seats) {
            if (!s) continue;
            if (s.leaving) { this._unseat(room, s, s.leaveReason || 'left'); continue; }
            if (s.kicked) { this._unseat(room, s, 'kicked'); continue; }   // [KICK_0_10_27]
            if (s.held) continue;
            // [REBUY_0_10_1] 칩 0 — 정산하고 자리는 잡아 둔다(「올인」). 돌아온 뒤 한 판을 치면 「바이인 완료」 표시를 내린다
            const shown = s.rebuy === 'done' && played.includes(s.seat);
            if (shown) s.rebuy = null;
            if (this._busted(s)) this._hold(room, s);
            else if (shown) this._broadcast(room, 'seat', { seat: this._publicSeat(room, s) });
        }
        room.settling = false;
        if (this._timeOver(room)) return this._close(room, 'time');
        // [READY_SESSION_0_10_6] 마지막 판까지 끝났으면 / 칠 사람이 2명 아래면 준비 게이트로 — 결과 연출이 끝난 뒤 화면에 띄운다
        const pause = RESULT_PAUSE_MS + extraMs;
        room.resumeAt = this.clock.now() + pause;   // [RESULT_HOLD_0_10_25]
        const ss = room.session;
        if (room.stopNext) this._stopNow(room, pause);   // [STOP_NEXT_0_10_69] 방장이 정한 「이 판 뒤 종료」
        else if (ss && ss.finalLeft === 0 && ss.finalNo > 0) this._endSession(room, pause);
        else if (!room.gate && this._gatePlayers(room).length < 2) this._rearmGate(room, pause);
        // [ROOM_SIZE_0_10_89] 인원 바꾸기를 기다리는 중이면 결과 연출이 끝난 그때(다음 판 직전) 자리를 옮긴다
        this.clock.setTimeout(() => { if (room.sizeNext) this._applySize(room); this._maybeStart(room); }, pause);
    }

    /**
     * 옛 방식 — 좌석표의 끝 시각(room.endsAt)이 지나면 방을 닫고 모두 정산한다.
     * [READY_SESSION_0_10_6] 게임 시간(room.sessionMin)이 있는 좌석표면 끝 시각으로 닫지 않는다(마지막 3판 뒤 준비 게이트)
     */
    _timeOver(room) {
        return !room.rules.sessionMin && !!room.rules.endsAt && this.clock.now() >= room.rules.endsAt;
    }

    // ------------------------------------------------------------ 일어나기 · 정산 · 닫기

    _unseat(room, s, reason) {
        if (s.goneTimer) { this.clock.clearTimeout(s.goneTimer); s.goneTimer = null; }
        if (s.awayTimer) { this.clock.clearTimeout(s.awayTimer); s.awayTimer = null; }   // [AWAY_0_10_16]
        room.seats[s.seat] = null;
        this.tokens.delete(s.token);
        this.liveSessions.delete(s.sessionId);
        // [REJOIN_SAME_0_10_36] 게임 시간 중에 스스로(나가기·연결 끊김·자리 비움) 칩을 들고 일어나면 — 이 게임 시간이 끝날 때까지 그 칩이 다시 들어올 금액.
        //   정산서에 owe·oweUntil 로 실어 콘솔이 다음 바이인 금액을 그 값으로 정한다. 강퇴·테이블 닫힘·같은 회원 새 세션은 아니다
        const ss = room.session;
        const owe = ss && OWE_REASONS.has(reason) && s.stack > 0 ? { chips: round3(s.stack), until: ss.endsAt } : null;
        if (owe) this.owed.set(room.id + '|' + s.odcId, owe);
        this._settle({ roomId: room.id, tid: s.tid, sessionId: s.sessionId, odcId: s.odcId, buyIn: s.buyIn, currency: s.currency,
            cashOut: s.stack, rakePaid: s.rakePaid, hands: s.hands, reason, ...(owe ? { owe: owe.chips, oweUntil: owe.until } : {}), ...(room.rules.mode === 'sng' ? { mode: 'sng' } : {}) });
        this._send(s, 'settled', { cashOut: s.stack, reason });
        for (const c of s.clients) c.end();
        this._broadcast(room, 'seat', { seat: { seat: s.seat, empty: true } });
        if (room.seats.every((x) => !x)) room.emptySince = this.clock.now();
        this._seatsChanged(room);   // [READY_SESSION_0_10_6]
    }

    /** 정산서 — 금액만. 엔진 키로 서명하고 사슬에 먼저 남긴 뒤 콘솔로 보낸다 */
    _settle(n) {
        const note = { v: 1, kind: 'settle', ...n, cashOut: round3(n.cashOut), at: this.clock.now(), engineSigFp: this.engine.call('info').keys.sigFp };
        const sig = this.engine.signNote(note);
        if (this.store) this.store.appendEvent('settle', { note, sig });
        this.outbox('settle', { note, sig });
    }

    _close(room, reason) {
        if (room.hand) { room.closing = true; return; }
        room.closing = true;
        if (room.startTimer) { this.clock.clearTimeout(room.startTimer); room.startTimer = null; }
        this._autoClear(room);   // [AUTO_START_0_10_100]
        this._clearSessionTimers(room);   // [READY_SESSION_0_10_6]
        if (room.session) { this._sessionLog(room, 'end', 'close'); room.session = null; }   // [SESSION_LOG_0_10_45] 게임 시간 도중 테이블이 닫혔다
        for (const s of room.seats) if (s) (s.held ? this._release(room, s, 'table-' + reason) : this._unseat(room, s, 'table-' + reason));
        for (const w of [...(room.watchers || new Map()).values()]) this._dropWatch(room, w);   // [WATCH_0_10_20]
        this.engine.call('closeTable', { tableId: room.tableId });
        this.rooms.delete(room.id);
    }

    /** 주기 정리 — 시간이 끝난 방, 오래 빈 방 */
    /** [TABLE_RECORD_2026_11_10] 이 테이블이 아직 열려 있나 — 열린 테이블의 기록은 밖에 내보내지 않는다 */
    isOpen(tableId) {
        for (const r of this.rooms.values()) if (r.tableId === String(tableId)) return true;
        return false;
    }

    sweep() {
        const now = this.clock.now();
        for (const room of [...this.rooms.values()]) {
            if (room.sng && !room.sng.startedAt && !room.closing && now > room.rules.sng.startAt + SNG_NO_START_MS) this._sngCancel(room);   // [SNG_0_10_92]
            else if (this._timeOver(room) && !room.hand) this._close(room, 'time');
            else if (room.emptySince && now - room.emptySince > EMPTY_ROOM_MS) this._close(room, 'empty');
        }
    }

    // ------------------------------------------------------------ 이벤트

    subscribe(token, client) {
        const wt = this.tokens.get(String(token || ''));
        if (wt && wt.watch) {   // [WATCH_0_10_20]
            const { room, watch: w } = wt;
            if (w.clients.size >= MAX_CLIENTS_PER_SEAT) throw new TableError('busy', 'too many connections for this watcher');
            w.clients.add(client);
            if (w.goneTimer) { this.clock.clearTimeout(w.goneTimer); w.goneTimer = null; }
            client.onClose(() => { w.clients.delete(client); if (!w.clients.size && room.watchers.get(w.token) === w) this._armWatchGone(room, w); });
            client.send('snapshot', this.snapshotWatch(room, w));
            return true;
        }
        const { room, s } = this._auth(token);
        if (s.clients.size >= MAX_CLIENTS_PER_SEAT) throw new TableError('busy', 'too many connections for this seat');
        s.clients.add(client);
        if (s.goneTimer) { this.clock.clearTimeout(s.goneTimer); s.goneTimer = null; }   // 다시 붙었다
        client.onClose(() => {
            s.clients.delete(client);
            if (!s.clients.size && room.seats[s.seat] === s) { this._armGone(room, s); this._sngGoneTurn(room, s); }
        });
        client.send('snapshot', this.snapshot(room, s));
        return true;
    }

    _send(s, event, data) {
        for (const c of s.clients) c.send(event, data);
    }

    _broadcast(room, event, data) {
        for (const s of room.seats) if (s) this._send(s, event, data);
        if (room.watchers) for (const w of room.watchers.values()) this._send(w, event, data);   // [WATCH_0_10_20] 관전자는 방송(공개)만 받는다
    }

    /** [SEAT_RAKE_0_10_109] 이 판 레이크 규칙 — 테이블 규칙 + 회원별 %(좌석표에 있는 자리만, 싯앤고 제외). 없으면 테이블 규칙 그대로(옛 판과 같은 모양) */
    _handRake(room, players) {
        const base = room.rules.rake;
        if (room.rules.mode === 'sng') return base;
        const sp = {};
        for (const p of players) if (typeof p.rakePct === 'number') sp[String(p.seat)] = p.rakePct;
        return Object.keys(sp).length ? { ...base, seatPct: sp } : base;
    }

    _publicSeat(room, s) {
        return { seat: s.seat, nickname: s.nickname, avatar: s.avatar, country: s.country || '', stack: s.stack, sitout: s.sitout, ...(s.bombOut ? { bombOut: true } : {}), awayUntil: s.sitout ? (s.awayUntil || 0) : 0, leaving: s.leaving, keys: s.keys, connected: s.clients.size > 0,
            busted: !!s.held || (this._busted(s) && !(room.hand && room.hand.seats.includes(s.seat))), rebuy: s.rebuy,
            bi: s.bi || 0, biNew: s.rebuy === 'done' ? (s.biNew || 0) : 0, biAmt: s.biAmt || 0, ...(s.netBase !== null && s.netBase !== undefined ? { pnl0: round3(s.netBase - (s.seatIn || 0)) } : {}), choosing: !!s.choosing, repick: !!(s.reseat || (s.pickable && !s.dealt)), reseat: !!s.reseat, ...(s.held && s.sngWaitUntil ? { sngWait: s.sngWaitUntil } : {}), ...(s.washOut > 0 ? { wash: s.washOut } : {}) };   // [WASH_0_10_94] 이 자리에서 워싱한 칩(프로필 손익에 더한다)   // [SNG_0_10_92] 리바인 기다리는 시각   // [SEAT_CHOOSE_0_10_26]   // [PROFILE_STATS_0_10_11] 프로필 창 — 바이인 합계(좌석표에 이미 공개된 금액의 합)   // [BUYIN_UNITS_0_10_4] 표시용 — 합계·방금 받은 개수   // [REBUY_0_10_1]
    }

    _publicHand(room) {
        const h = room.hand;
        if (!h) return null;
        const core = this._core(h);
        return {
            handId: h.handId, dealer: h.dealer, sb: h.sb, bb: h.bb, stage: h.stage,
            seats: h.seats.map((seat) => { const p = core.seats.get(seat); return { seat, stack: p.stack, bet: p.currentBet, folded: p.isFolded, allIn: p.isAllIn, act: (h.acts && h.acts[seat]) || null }; }),   // [BET_PANEL_0_10_64] act
            pot: core.pot, currentBet: core.currentBet, board: h.board, reveal: h.reveal,
            commitments: h.commitments, deckCommit: h.deckCommit, seedCommit: h.seedCommit, nextSeedCommit: room.seedCommit,
            toAct: h.toAct, q: h.q, deadline: h.deadline, dark: h.dark || [],
            ...(h.bomb ? { bomb: h.bomb, antes: h.antes } : {}),   // [BOMB_POT_0_10_31]
            ...(h.draws ? { draws: h.draws } : {}),   // [BD_DRAW_LOG_0_10_97]
        };
    }

    /** 접속하자마자 받는 현재 상태 — 남의 카드는 들어 있지 않다. 내 홀카드는 내 키로 잠긴 봉투로만 */
    snapshot(room, s) {
        const h = room.hand;
        return {
            room: { id: room.id, name: room.rules.name, game: room.rules.game || 'holdem', sb: room.rules.sb, bb: room.rules.bb, maxPlayers: room.rules.maxPlayers, rake: room.rules.rake, turnSec: room.rules.turnSec, endsAt: room.rules.endsAt, sessionMin: room.rules.sessionMin || 0, tip: room.rules.tip || 0, tipGive: room.rules.tipGive || 0, sizeNext: room.sizeNext || 0, ...(room.rules.mode === 'sng' ? { mode: 'sng' } : {}), ...(room.rules.noWash ? { noWash: true } : {}) },
            tableId: room.tableId, seedCommit: room.seedCommit, engine: this.engine.call('info').keys,
            me: s && { seat: s.seat, odcId: s.odcId, nickname: s.nickname, stack: s.stack, buyIn: s.buyIn, unit: s.unit, bi: s.bi || 0, rebuy: s.rebuy, currency: s.currency, display: s.display, keys: s.keys, sitout: s.sitout, ...(s.bombOut ? { bombOut: true } : {}), awayUntil: s.sitout ? (s.awayUntil || 0) : 0, timeBank: s.timeBank, tipN: s.tipN, darkNext: s.darkNext, ready: !!s.ready, choosing: !!s.choosing, washN: (room.washN && room.washN.get(s.odcId)) || 0, washUsed: !!(room.washUsed && room.washUsed.get(s.odcId) === this._washKey(room)), washAsk: !!s.washAsk },   // [WASH_0_10_94]
            seats: room.seats.map((x) => (x ? this._publicSeat(room, x) : null)),
            hand: this._publicHand(room),
            hole: s && h && h.seats.includes(s.seat) ? { handId: h.handId, envelope: h.envelopes[s.seat] || null } : null,
            turn: h && h.toAct !== null ? this._turnInfo(room) : null,
            gate: this._gateInfo(room), session: this._sessionInfo(room),   // [READY_SESSION_0_10_6]
            bombVote: s && room.session && room.session.vote ? room.session.vote.votes.get(s.odcId) || null : null,   // [BOMB_POT_0_10_31] 내 표만
            watch: this._watchInfo(room),   // [WATCH_0_10_20] 지금 관전 중인 방장
            watchList: this._watchList(room),   // [WATCH_LIST_ALL_0_10_87] 관전 중인 사람 이름 — 앉은 회원도
            ...(room.sng ? { sng: this._sngInfo(room) } : {}),   // [SNG_0_10_92]
        };
    }
}

/**
 * [SNG_0_10_92] 싯앤고 레벨 — 첫 판 시각부터 levelSec 마다 한 단계. 레벨표가 끝나면 마지막 레벨에서 단계마다 2배(최대 2^20).
 * @returns { level(1~), sb, bb, nextAt, nextSb, nextBb }
 */
function sngBlinds(R, i) {
    const L = R.levels;
    if (i < L.length) return L[i];
    const f = 2 ** Math.min(20, i - L.length + 1), last = L[L.length - 1];
    return [round3(last[0] * f), round3(last[1] * f)];
}
function sngLevelAt(R, startedAt, now) {
    const ms = R.levelSec * 1000;
    const i = Math.max(0, Math.floor((now - startedAt) / ms));
    const [sb, bb] = sngBlinds(R, i), [nextSb, nextBb] = sngBlinds(R, i + 1);
    return { level: i + 1, sb, bb, nextAt: startedAt + (i + 1) * ms, nextSb, nextBb };
}

/**
 * [ROOM_SIZE_0_10_89] 인원을 바꿀 때 자리 번호 옮기기 — { 옛 자리: 새 자리 }. 앉은 순서(시계 방향)는 언제나 그대로다.
 *   9 → 11: 9인 배치의 각 자리를 11인 배치에서 같은 곳으로(화면 ROLE_11 과 같은 짝) — 새 빈자리 두 곳(3·9)이 생긴다.
 *   11 → 9: 앉은 자리만 11인 배치의 같은 곳(ROLE_11)으로, 겹치거나 넘치면 순서를 지키며 가장 가까운 자리로 민다
 */
const ROLE_11 = [0, 1, 2, 2, 3, 4, 5, 6, 7, 7, 8];
const GROW_9_11 = [0, 1, 2, 4, 5, 6, 7, 8, 10];
function sizeMap(occupied, from, to) {
    const map = {};
    if (from === 9 && to === 11) { for (let i = 0; i < 9; i++) map[i] = GROW_9_11[i]; return map; }
    const pref = (i) => (from === 11 && to === 9 ? ROLE_11[i] : Math.min(to - 1, Math.round(i * (to - 1) / Math.max(1, from - 1))));
    const list = [...occupied].sort((a, b) => a - b), a = list.map(pref), n = list.length;
    for (let j = 1; j < n; j++) a[j] = Math.max(a[j], a[j - 1] + 1);
    for (let j = n - 1; j >= 0; j--) a[j] = Math.min(a[j], (j + 1 < n ? a[j + 1] - 1 : to - 1));
    list.forEach((i, j) => { map[i] = a[j]; });
    return map;
}

/**
 * 좌석표 규칙이 테이블과 같은가. [ROOM_SIZE_0_10_89] 인원(maxPlayers)은 비교하지 않는다 — 방장이 인원을 바꾸면 테이블은 다음 판부터 새 인원이고,
 *   그 사이·직후에 콘솔이 서명한 좌석표(옛 인원·새 인원)도 앉을 수 있어야 한다. 앉는 자리는 테이블 인원 안에서만(join). 새 테이블은 좌석표 인원으로 연다
 */
function sameRules(a, b) {
    return (a.game || 'holdem') === (b.game || 'holdem') && a.sb === b.sb && a.bb === b.bb && a.rake.percent === b.rake.percent && a.rake.minPot === b.rake.minPot && (a.rake.unit || 0) === (b.rake.unit || 0) && (a.rake.cap || 0) === (b.rake.cap || 0)
        && (a.mode || '') === (b.mode || '') && C.stableStringify(sngCmp(a.sng)) === C.stableStringify(sngCmp(b.sng));   // [SNG_READY_0_10_104] expect(참가 인원)는 비교하지 않는다 — 테이블을 연 첫 좌석표 값   // [SNG_0_10_92] 싯앤고 규칙(레벨표·시작 칩·시각)까지 같아야   // [TURN15_0_10_29] 차례 시간은 비교하지 않는다 — 열린 테이블은 처음 시간 그대로, 새 테이블부터 새 시간(콘솔이 기본값을 바꿔도 앉는 길이 막히지 않게)
}

/** [SNG_READY_0_10_104] 좌석표끼리 비교할 싯앤고 규칙 — expect 는 뺀다(배포 전에 열린 테이블·옛 좌석표와도 같은 방으로) */
function sngCmp(x) { if (!x) return null; const { expect: _e, ...rest } = x; return rest; }

module.exports = { TableServer, TableError, TicketError, sizeMap, sngLevelAt };
