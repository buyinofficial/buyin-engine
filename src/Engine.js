/**
 * Engine — 테이블·회원 키·씨앗 약속·판을 관리하고, 운영 서버(소켓 서버)의 요청을 받는다.
 *
 * 운영 서버는 이 엔진을 믿지 않아도 되고, 이 엔진도 운영 서버를 믿지 않는다:
 *   · 홀카드는 회원 브라우저 키로 잠근 봉투로만 내보낸다. 운영 서버는 봉투를 전달만 한다.
 *   · 보드·남의 홀카드는 규칙상 공개할 때가 됐을 때만 내보낸다(HandCore).
 *   · 칩이 움직이는 액션은 회원 서명이 있어야 받는다.
 *   · 판이 끝나면 씨앗·덱·액션·결과 전체를 담은 기록에 엔진 키로 서명해 내준다. 누구나 verify.js 로 다시 돌려 볼 수 있다.
 *
 * TEE 안에서 돌 때는 엔진 키가 증명서(attestation)에 묶인다 — 이 키로 서명된 기록은 "공개된 그 코드"가 만든 것이다.
 * 일반 프로세스(개발 모드)에서는 증명서가 없다(info().mode = 'dev').
 */

const crypto = require('crypto');
const C = require('./crypto');
const cards = require('./cards');
const HandCore = require('./HandCore');
const pkg = require('../package.json');

const { HandError } = HandCore;

const MAX_SEATS = 11;   // 11인 방까지 (카드 2×11 + 보드 5 + 번 3 = 30장)
const MAX_ID_LEN = 64;
const MAX_MONEY = 1e12;

/** 유한한 양수이고 최소 단위(0.001) 아래 자리가 없는 금액 */
function validMoney(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 && n < MAX_MONEY && Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6;
}

/** 판 하나가 이 시간 넘게 움직이지 않으면 버린다 (운영 서버가 죽은 경우) */
const HAND_IDLE_MS = 30 * 60 * 1000;
const TABLE_IDLE_MS = 6 * 60 * 60 * 1000;

class Engine {
    /**
     * @param {object} [opts]
     * @param {boolean} [opts.allowUnsigned]  키 없는 좌석의 서명 없는 액션·평문 카드 허용 (시험 전용 — 운영에서 켜지 말 것)
     * @param {string} [opts.mode]            'dev' | 'nitro' …  증명서 종류
     * @param {function} [opts.attest]        (publicKeys) => 증명서. TEE 에서만 준다
     * @param {function} [opts.onRecord]      (record, sig) => void. 판 기록을 TEE 디스크에 남긴다(store.js). 던지면 그 판은 닫히지 않는다
     */
    constructor(opts = {}) {
        this.allowUnsigned = !!opts.allowUnsigned;
        this.mode = opts.mode || 'dev';
        // RULES.md 2장 — 검사를 느슨하게 하는 시험 설정은 개발 모드에서만. TEE(운영) 모드에서 켜려 하면 뜨지 않는다.
        if (this.allowUnsigned && this.mode !== 'dev') throw new Error('allowUnsigned is only allowed in dev mode');
        this.attest = typeof opts.attest === 'function' ? opts.attest : null;
        this.onRecord = typeof opts.onRecord === 'function' ? opts.onRecord : null;
        this.sigKeys = C.generateKeyPair();
        this.ecdhKeys = C.generateKeyPair();
        this.sigJwk = C.publicJwk(this.sigKeys.publicKey);
        this.ecdhJwk = C.publicJwk(this.ecdhKeys.publicKey);
        this.startedAt = Date.now();
        this.tables = new Map();
        this.hands = new Map();
    }

    // ------------------------------------------------------------ 공개 정보

    info() {
        const keys = { sig: this.sigJwk, ecdh: this.ecdhJwk, sigFp: C.fingerprint(this.sigJwk), ecdhFp: C.fingerprint(this.ecdhJwk) };
        return {
            name: pkg.name,
            version: pkg.version,
            commit: process.env.BUYIN_COMMIT || null,   // 이 이미지를 만든 GitHub 커밋 (Dockerfile GIT_COMMIT)
            mode: this.mode,
            startedAt: this.startedAt,
            allowUnsigned: this.allowUnsigned,
            keys,
            attestation: this.attest ? this.attest(keys) : null,
        };
    }

    /**
     * 콘솔로 보내는 통지(정산서 등) 서명 — 판 기록 서명과 섞이지 않게 앞에 'buyin-note-v1|' 를 붙인다.
     * 확인: C.verify(엔진 서명키, 'buyin-note-v1|' + stableStringify(note), sig)
     */
    signNote(note) {
        return C.sign(this.sigKeys.privateKey, 'buyin-note-v1|' + C.stableStringify(note));
    }

    _signRecord(record) {
        return C.sign(this.sigKeys.privateKey, C.stableStringify(record));
    }

    // ------------------------------------------------------------ 테이블

    openTable({ meta } = {}) {
        this._gc();
        if (this.tables.size >= 5000) throw new HandError('busy', 'too many tables');
        const tableId = 't_' + crypto.randomBytes(9).toString('base64url');
        const seed = cards.newSeed();
        this.tables.set(tableId, {
            id: tableId,
            meta: meta && typeof meta === 'object' ? { roomId: String(meta.roomId || '').slice(0, 32) } : null,
            seed,
            seedCommit: cards.seedCommitOf(seed),
            entropy: new Map(),        // odcId → { hex, sig } (지금 씨앗 약속에 묶인 값)
            keys: new Map(),           // odcId → { sig, ecdh, sigKey, ecdhKey, sigFp, ecdhFp }
            handNo: 0,
            liveHandId: null,
            usedAt: Date.now(),
        });
        this._gc();
        return { tableId, seedCommit: cards.seedCommitOf(seed) };
    }

    _table(tableId) {
        const t = this.tables.get(String(tableId));
        if (!t) throw new HandError('table', 'unknown table');
        t.usedAt = Date.now();
        return t;
    }

    closeTable({ tableId }) {
        const t = this.tables.get(String(tableId));
        if (!t) return { ok: true };
        if (t.liveHandId) this.abortHand({ handId: t.liveHandId, reason: 'table closed' });
        this.tables.delete(t.id);
        return { ok: true };
    }

    /**
     * 회원 키 등록. 회원이 자기 서명 키로 "이 테이블에 이 두 키를 쓴다"에 서명해야 한다.
     * 키는 판을 시작할 때 고정된다 — 판 도중에 (운영 서버가) 키를 바꿔 끼워도 그 판의 홀카드 봉투·서명 확인은 처음 키 그대로라
     * 가로챌 것이 없다. 바뀐 키는 다음 판부터 쓰이고, 엔진 확인 서명이 화면에 가므로 회원은 자기 키가 아니면 알아챈다.
     */
    registerKeys({ tableId, odcId, sig, ecdh, proof }) {
        const t = this._table(tableId);
        const id = String(odcId);
        if (!id || id.length > MAX_ID_LEN) throw new HandError('input', 'bad player id');
        if (t.keys.size >= 500 && !t.keys.has(id)) throw new HandError('input', 'too many keys on this table');
        const sigKey = C.importPublicJwk(sig);
        const ecdhKey = C.importPublicJwk(ecdh);
        const sigFp = C.fingerprint(sig);
        const ecdhFp = C.fingerprint(ecdh);
        if (!C.verify(sigKey, C.msgRegister(t.id, id, sigFp, ecdhFp), proof)) throw new HandError('auth', 'bad registration proof');
        const prev = t.keys.get(id);
        const changed = !prev || prev.sigFp !== sigFp || prev.ecdhFp !== ecdhFp;
        // 진행 중인 판은 판을 시작할 때의 키를 그대로 쓴다(HandCore 가 좌석별로 들고 있고, 봉투도 그때 잠겼다).
        // 그래서 판 도중에 키가 바뀌어도 그 판의 카드·서명에는 아무 영향이 없다 — 새 키는 다음 판부터다.
        t.keys.set(id, { sig: C.publicJwk(sigKey), ecdh: C.publicJwk(ecdhKey), sigKey, ecdhKey, sigFp, ecdhFp });
        return {
            ok: true, changed, sigFp, ecdhFp,
            confirm: C.sign(this.sigKeys.privateKey, C.msgKeyConfirm(t.id, id, sigFp, ecdhFp)),
            seedCommit: t.seedCommit,
        };
    }

    /** 다음 판 섞기에 보탤 회원 무작위 값 — 지금 씨앗 약속에 서명으로 묶여 있어야 받는다 */
    addEntropy({ tableId, odcId, seedCommit, hex, sig }) {
        const t = this._table(tableId);
        const id = String(odcId);
        if (String(seedCommit) !== t.seedCommit) throw new HandError('stale', 'entropy is for another seed commit');
        if (!/^[0-9a-f]{32,128}$/.test(String(hex || ''))) throw new HandError('entropy', 'entropy must be 16..64 bytes hex');
        const k = t.keys.get(id);
        if (!k) throw new HandError('auth', 'no key registered');
        if (!C.verify(k.sigKey, C.msgEntropy(t.id, t.seedCommit, hex), sig)) throw new HandError('auth', 'bad entropy signature');
        t.entropy.set(id, { hex: String(hex), sig: String(sig) });
        return { ok: true };
    }

    // ------------------------------------------------------------ 판

    /**
     * 새 판. 운영 서버가 좌석·스택·버튼 위치를 넘긴다. 엔진이 블라인드를 걷고 카드를 나눈다.
     * @returns 판 번호, 공개 약속, 좌석별 홀카드 봉투, 다음 판 씨앗 약속
     */
    startHand({ tableId, handNo, seats, dealer, sb, bb, smallBlind, bigBlind, peek, rake, strictOrder, game, bomb, level }) {
        const t = this._table(tableId);
        if (t.liveHandId) {
            const live = this.hands.get(t.liveHandId);
            if (live && live.core.stage !== 'done' && live.core.stage !== 'aborted') throw new HandError('busy', 'previous hand is still running');
        }
        // RULES.md 5장 — 운영 서버가 보낸 값은 전부 의심한다
        if (!Array.isArray(seats) || seats.length < 2 || seats.length > MAX_SEATS) throw new HandError('input', 'seats must be 2..11');
        const list = seats.map(s => ({ seat: Number(s && s.seat), odcId: String(s && s.odcId), stack: Number(s && s.stack) }));
        for (const s of list) {
            if (!Number.isInteger(s.seat) || s.seat < 0 || s.seat >= MAX_SEATS) throw new HandError('input', 'bad seat');
            if (!s.odcId || s.odcId.length > MAX_ID_LEN) throw new HandError('input', 'bad player id');
            if (!validMoney(s.stack)) throw new HandError('input', 'bad stack');
        }
        if (new Set(list.map(s => s.odcId)).size !== list.length) throw new HandError('input', 'same player twice');
        if (!validMoney(smallBlind) || !validMoney(bigBlind) || Number(smallBlind) >= Number(bigBlind)) throw new HandError('input', 'bad blinds');
        // 레이크는 테이블 규칙 — 0~20%, 최소 팟 0 이상. 판 기록에 그대로 남아 누구나 확인한다
        const rakeRule = { percent: Number(rake && rake.percent) || 0, minPot: Number(rake && rake.minPot) || 0 };
        // [CHIP_UNIT_0_10_6] 칩 단위 — 원화 방(1원)만 적는다. 없으면 종전 0.001(옛 판 기록과 같은 모양)
        if (rake && rake.unit !== undefined && rake.unit !== null && Number(rake.unit) !== 0.001) {
            if (Number(rake.unit) !== 1) throw new HandError('input', 'bad chip unit');
            rakeRule.unit = 1;
        }
        if (!(rakeRule.percent >= 0 && rakeRule.percent <= 20) || !(rakeRule.minPot >= 0 && rakeRule.minPot < MAX_MONEY)) throw new HandError('input', 'bad rake rule');
        // [RAKE_CAP_0_10_29] 한 판 레이크 상한(칩) — 테이블 규칙, 판 기록에 남아 verify 가 같은 상한으로 다시 계산한다. 없으면 상한 없음(옛 기록과 같은 모양)
        if (rake && rake.cap !== undefined && rake.cap !== null && Number(rake.cap) !== 0) {
            const cap = Number(rake.cap);
            if (!validMoney(cap) || cap >= MAX_MONEY || (rakeRule.unit === 1 && !Number.isInteger(cap))) throw new HandError('input', 'bad rake cap');
            rakeRule.cap = cap;
        }
        // [SEAT_RAKE_0_10_109] 회원별 레이크 % — 그 회원이 들어온 파트너사이트의 규정(콘솔이 좌석표에 서명해 넣은 값). {자리: %}, 0~20%, 소수 둘째 자리.
        //   이 판에 든 자리만, 판 기록 rake.seatPct 에 남아 verify 가 같은 규칙으로 다시 계산한다. 없으면 종전 모양 그대로(옛 판과 같음)
        if (rake && rake.seatPct && typeof rake.seatPct === 'object') {
            const inHand = new Set((seats || []).map((x) => Number(x && x.seat)));
            const sp = {};
            for (const [k, v] of Object.entries(rake.seatPct)) {
                const seat = Number(k), pct = Number(v);
                if (!Number.isInteger(seat) || !inHand.has(seat)) throw new HandError('input', 'bad seat rake seat');
                if (!(pct >= 0 && pct <= 20) || Math.abs(pct * 100 - Math.round(pct * 100)) > 1e-6) throw new HandError('input', 'bad seat rake');
                sp[String(seat)] = pct;
            }
            if (Object.keys(sp).length) rakeRule.seatPct = sp;
        }
        // [BOMB_POT_0_10_31] 붐팟 앤티(칩) — 양수, 원화 방(칩 단위 1)은 정수
        let bombAnte = 0;
        if (bomb !== undefined && bomb !== null && Number(bomb) !== 0) {
            bombAnte = Number(bomb);
            if (!validMoney(bombAnte) || bombAnte >= MAX_MONEY || (rakeRule.unit === 1 && !Number.isInteger(bombAnte))) throw new HandError('input', 'bad bomb ante');
        }
        // [SNG_0_10_92] 싯앤고 블라인드 레벨(1~) — 판 기록에 남아 그 판 블라인드가 어느 레벨인지 누구나 본다(블라인드 값 자체는 smallBlind·bigBlind)
        const sngLevel = level === undefined || level === null ? 0 : Number(level);
        if (sngLevel && !(Number.isInteger(sngLevel) && sngLevel >= 1 && sngLevel <= 1000)) throw new HandError('input', 'bad level');
        // 키가 없는 좌석(접속 안 한 토너먼트 참가자 등)도 판에는 들어간다 — 카드는 아무에게도 안 나가고(봉투 없음),
        // 칩이 나가는 액션은 서명이 없으니 할 수 없다. 운영 서버가 대신 할 수 있는 건 체크·폴드뿐이다.
        for (const s of list) {
            const k = t.keys.get(s.odcId);
            s.sigJwk = k ? k.sig : null;
        }

        t.handNo += 1;
        const handId = t.id + '.' + t.handNo;
        const seed = t.seed;
        const seedCommit = t.seedCommit;
        const entropy = [];
        for (const s of list) {
            const e = t.entropy.get(s.odcId);
            if (e) entropy.push({ seat: s.seat, odcId: s.odcId, hex: e.hex, sig: e.sig });
        }
        // [OMAHA_0_10_23] 게임 — holdem(기본) · plo4 · plo5. HandCore 가 모르는 값·카드가 모자란 인원은 거절한다
        const gameName = game === undefined || game === null || game === '' ? 'holdem' : String(game);
        if (!['holdem', 'plo4', 'plo5', 'badugi'].includes(gameName)) throw new HandError('input', 'unknown game');   // [BADUGI_0_10_96]
        if (gameName === 'badugi' && (bombAnte || sngLevel)) throw new HandError('input', 'no bomb pot or sit & go in badugi');
        const deck = cards.shuffledDeck(seed, handId, entropy);
        const { commitments, deckCommit } = cards.commitDeck(seed, handId, deck);

        const core = new HandCore({
            handId, seed, deck, seats: list, dealer: Number(dealer), sb: Number(sb), bb: Number(bb),
            smallBlind, bigBlind, peek: !!peek, allowUnsigned: this.allowUnsigned, rake: rakeRule, strictOrder: !!strictOrder, game: gameName,
            ...(bombAnte ? { bomb: bombAnte } : {}),
            shortAllIn: true,   // [SHORT_ALLIN_0_10_98] 모자란 올인은 베팅을 다시 열지 않는다(TDA) — 0.10.98 부터 모든 새 판
        });

        // 다음 판 씨앗은 지금 정해 약속만 알린다 — 이번 판 동안 회원들이 그 약속에 무작위 값을 보탠다
        t.seed = cards.newSeed();
        t.seedCommit = cards.seedCommitOf(t.seed);
        t.entropy = new Map();
        t.liveHandId = handId;

        const envelopes = {};
        for (const s of list) {
            const k = t.keys.get(s.odcId);
            const payload = { h: handId, seat: s.seat, cards: core.holeOpenings(s.seat) };
            if (k) envelopes[s.seat] = C.sealEnvelope(this.ecdhKeys.privateKey, k.ecdhKey, handId, payload);
            else if (this.allowUnsigned) envelopes[s.seat] = { v: 0, plain: payload };   // dev 시험 전용 평문
            else envelopes[s.seat] = null;                                                // 키 없음 — 카드는 엔진 안에만
        }

        this.hands.set(handId, {
            table: t, core, handNo: Number(handNo) || t.handNo, seedCommit, entropy, deckCommit, commitments,
            startedAt: Date.now(), usedAt: Date.now(), times: [], ...(sngLevel ? { level: sngLevel } : {}),
            keys: Object.fromEntries(list.map(s => [s.seat, t.keys.get(s.odcId) ? { sig: t.keys.get(s.odcId).sig, ecdh: t.keys.get(s.odcId).ecdh } : null])),
        });
        this._gc();
        return {
            handId,
            seedCommit,
            deckCommit,
            commitments,
            entropySeats: entropy.map(e => e.seat),
            blinds: core.blinds,
            ...(core.bomb ? { bomb: core.bomb, antes: core.antes } : {}),   // [BOMB_POT_0_10_31]
            rake: core.rake,
            envelopes,
            nextSeedCommit: t.seedCommit,
            turn: core.turns,
        };
    }

    _hand(handId) {
        const h = this.hands.get(String(handId));
        if (!h) throw new HandError('hand', 'unknown hand');
        h.usedAt = Date.now();
        return h;
    }

    /**
     * [ACT_TIMES_0_10_103] 판 기록 log 한 줄마다 일어난 시각(판 시작부터 ms) — 리플레이가 실제 게임과 같은 간격으로 보여 주게.
     *   log 와 따로 둔다(verify 는 log 를 다시 계산해 그대로 비교하므로 log 줄은 바꾸지 않는다). 시각은 테이블의 모두가 이미 본 공개 정보
     */
    _stamp(h) {
        if (!h.times) return;
        const ms = Date.now() - h.startedAt;
        while (h.times.length < h.core.log.length) h.times.push(ms);
    }

    act({ handId, entry }) {
        const h = this._hand(handId);
        const r = h.core.apply(entry || {});
        this._stamp(h);
        const out = { ok: true, res: r.res, status: r.status, turn: h.core.turns };
        // [BADUGI_0_10_96] 바둑이 카드 바꾸기 — 바꾼 장수는 공개, 바뀐 패 전체는 그 회원 키(판 시작 때 고정)로 다시 잠근 봉투로만
        if (r.drew) out.draw = { seat: r.drew.seat, n: r.drew.n, envelope: this._sealHole(h, r.drew.seat, h.core.stage) };
        return out;
    }

    /** [BADUGI_0_10_96] 판 시작 때의 그 좌석 키로 지금 패를 잠근다. 키가 없으면 엔진 안에만(dev 시험은 평문) */
    _sealHole(h, seat, stage) {
        const k = h.keys[seat];
        const payload = { h: h.core.handId, seat, cards: h.core.holeOpenings(seat), stage };
        if (k && k.ecdh) return C.sealEnvelope(this.ecdhKeys.privateKey, C.importPublicJwk(k.ecdh), h.core.handId, payload);
        return this.allowUnsigned ? { v: 0, plain: payload } : null;
    }

    /** 다음 보드 — 이번 베팅 라운드가 규칙대로 끝났을 때만 */
    board({ handId }) {
        const h = this._hand(handId);
        const r = h.core.advance();
        this._stamp(h);
        return { ok: true, stage: r.stage, cards: r.cards, status: h.core.status(), turn: h.core.turns };
    }

    runout({ handId }) {
        const h = this._hand(handId);
        const out = h.core.runout();
        this._stamp(h);
        return { ok: true, ...out };
    }

    /** 쇼다운 또는 폴드승으로 판을 끝낸다. 결과와 서명된 판 기록을 함께 준다 */
    finish({ handId }) {
        const h = this._hand(handId);
        const st = h.core.status();
        let out;
        if (st === 'showdown') {
            const r = h.core.showdown();
            out = { type: 'showdown', holes: r.holes, board: r.board, result: r.result };
        } else if (st === 'uncontested') {
            const r = h.core.uncontested();
            out = { type: 'uncontested', result: r.result, peekBoard: r.peekBoard };
        } else {
            throw new HandError('finish', `hand cannot finish now (status=${st})`);
        }
        const { record, sig } = this._closeHand(h);
        return { ok: true, ...out, record, sig };
    }

    abortHand({ handId, reason }) {
        const h = this.hands.get(String(handId));
        if (!h) return { ok: true, missing: true };
        if (h.core.stage === 'done') return { ok: false, error: 'hand already finished' };
        h.core.abort(reason || 'aborted');
        const { record, sig } = this._closeHand(h);
        return { ok: true, record, sig };
    }

    _closeHand(h) {
        const s = h.core.summary();
        const record = {
            v: 1,
            engine: { name: pkg.name, version: pkg.version, mode: this.mode, sigFp: C.fingerprint(this.sigJwk) },
            tableId: h.table.id,
            handId: h.core.handId,
            handNo: h.handNo,
            startedAt: h.startedAt,
            endedAt: Date.now(),
            seats: s.order.map(seat => ({ seat, odcId: h.core.seats.get(seat).odcId, keys: h.keys[seat] })),
            seed: h.core.seed,
            seedCommit: h.seedCommit,
            entropy: h.entropy,
            deck: h.core.deck,
            deckCommit: h.deckCommit,
            dealer: s.dealer, sb: s.sb, bb: s.bb, smallBlind: s.smallBlind, bigBlind: s.bigBlind, peek: h.core.peek, rake: h.core.rake,
            allowUnsigned: h.core.allowUnsigned,
            ...(h.core.strictOrder ? { strictOrder: true } : {}),
            ...(h.core.shortAllIn ? { shortAllIn: true } : {}),   // [SHORT_ALLIN_0_10_98] 이 규칙으로 친 판 — verify 가 같은 규칙으로
            ...(h.core.game !== 'holdem' ? { game: h.core.game } : {}),   // [OMAHA_0_10_23] 홀덤 판 기록은 예전 모양 그대로
            ...(h.core.bomb ? { bomb: h.core.bomb, antes: s.antes } : {}),   // [BOMB_POT_0_10_31] 붐팟 판 — 앤티·규칙. 아닌 판은 예전 모양 그대로
            ...(h.level ? { level: h.level } : {}),   // [SNG_0_10_92] 싯앤고 레벨. 아닌 판은 예전 모양 그대로
            ...(h.core.badugi ? { ante: h.core.ante, antes: s.antes } : {}),   // [BADUGI_0_10_96] 앤티(= SB). 바꾸기 내역은 log 의 DRAW 줄(d 버린 카드 · g 받은 카드)
            blinds: s.blinds,
            holes: s.holes,
            board: s.board,
            stacksStart: s.stacksStart,
            stacksEnd: s.stacksEnd,
            log: s.log,
            ...(h.times && h.times.length === s.log.length ? { times: h.times } : {}),   // [ACT_TIMES_0_10_103] log 줄마다 판 시작부터 ms
            result: s.result,
            nextSeedCommit: h.table.seedCommit,
        };
        const sig = this._signRecord(record);
        // 기록을 남기지 못하면 판을 닫지 않는다 — 오류가 운영 서버로 가고 운영 서버는 그 판을 무효로 한다
        if (this.onRecord) this.onRecord(record, sig);
        if (h.table.liveHandId === h.core.handId) h.table.liveHandId = null;
        this.hands.delete(h.core.handId);
        return { record, sig };
    }

    _gc() {
        const now = Date.now();
        for (const [id, h] of this.hands) {
            if (now - h.usedAt > HAND_IDLE_MS) {
                if (h.table.liveHandId === id) h.table.liveHandId = null;
                this.hands.delete(id);
            }
        }
        for (const [id, t] of this.tables) {
            if (now - t.usedAt > TABLE_IDLE_MS && !t.liveHandId) this.tables.delete(id);
        }
    }

    /**
     * RPC 진입점 — 서버(server.js)와 같은 프로세스 연결(소켓 서버 시험) 둘 다 이걸 부른다.
     * 오류는 던지지 않고 { ok:false, error, code } 로 돌려준다.
     */
    call(method, params) {
        const fn = Engine.METHODS[method];
        if (!fn) return { ok: false, code: 'method', error: `unknown method ${method}` };
        try {
            const r = this[fn](params || {});
            return r && r.ok === undefined ? { ok: true, ...r } : r;
        } catch (e) {
            return { ok: false, code: e.code || 'error', error: e.message };
        }
    }
}

Engine.METHODS = {
    info: 'info',
    openTable: 'openTable',
    closeTable: 'closeTable',
    registerKeys: 'registerKeys',
    addEntropy: 'addEntropy',
    startHand: 'startHand',
    act: 'act',
    board: 'board',
    runout: 'runout',
    finish: 'finish',
    abortHand: 'abortHand',
};

module.exports = Engine;
