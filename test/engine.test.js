const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Engine = require('../src/Engine');
const C = require('../src/crypto');
const cards = require('../src/cards');
const { verifyRecord } = require('../src/verify');

/** 브라우저 대신 — 회원 키 두 벌과 서명 */
function makePlayer(odcId) {
    const sig = C.generateKeyPair();
    const ecdh = C.generateKeyPair();
    return {
        odcId: String(odcId),
        sig, ecdh,
        sigJwk: C.publicJwk(sig.publicKey),
        ecdhJwk: C.publicJwk(ecdh.publicKey),
        signAct(handId, q, action, amount) { return C.sign(sig.privateKey, C.msgAction(handId, q, action, amount)); },
    };
}

function register(engine, tableId, p) {
    const sigFp = C.fingerprint(p.sigJwk), ecdhFp = C.fingerprint(p.ecdhJwk);
    const r = engine.call('registerKeys', { tableId, odcId: p.odcId, sig: p.sigJwk, ecdh: p.ecdhJwk, proof: C.sign(p.sig.privateKey, C.msgRegister(tableId, p.odcId, sigFp, ecdhFp)) });
    assert.ok(r.ok, r.error);
    const engineKey = C.importPublicJwk(engine.call('info').keys.sig);
    assert.ok(C.verify(engineKey, C.msgKeyConfirm(tableId, p.odcId, sigFp, ecdhFp), r.confirm), 'engine confirms the key');
    return r;
}

function setupTable(n, opts = {}) {
    const engine = new Engine(opts);
    const { tableId, seedCommit } = engine.call('openTable', {});
    const players = [];
    for (let i = 0; i < n; i++) {
        const p = makePlayer(100 + i);
        p.seat = i;
        register(engine, tableId, p);
        const hex = crypto.randomBytes(32).toString('hex');
        assert.ok(engine.call('addEntropy', { tableId, odcId: p.odcId, seedCommit, hex, sig: C.sign(p.sig.privateKey, C.msgEntropy(tableId, seedCommit, hex)) }).ok);
        players.push(p);
    }
    return { engine, tableId, players };
}

function start(engine, tableId, players, stacks, extra = {}) {
    const r = engine.call('startHand', {
        tableId, handNo: 1,
        seats: players.map((p, i) => ({ seat: p.seat, odcId: p.odcId, stack: stacks[i] })),
        dealer: players[0].seat,
        sb: players.length === 2 ? players[0].seat : players[1].seat,
        bb: players.length === 2 ? players[1].seat : players[2].seat,
        smallBlind: 1, bigBlind: 2, peek: true, ...extra,
    });
    assert.ok(r.ok, r.error);
    return r;
}

test('같은 씨앗·값이면 같은 덱, 약속과 공개가 맞는다', () => {
    const seed = cards.newSeed();
    const ent = [{ seat: 2, hex: 'aa'.repeat(16) }, { seat: 0, hex: 'bb'.repeat(16) }];
    const d1 = cards.shuffledDeck(seed, 'h1', ent);
    const d2 = cards.shuffledDeck(seed, 'h1', [...ent].reverse());
    assert.deepStrictEqual(d1, d2, '받은 순서와 무관');
    assert.strictEqual(new Set(d1).size, 52);
    assert.notDeepStrictEqual(d1, cards.shuffledDeck(seed, 'h1', [{ seat: 0, hex: 'bc'.repeat(16) }]), '회원 값이 바뀌면 덱이 바뀐다');
    const { commitments } = cards.commitDeck(seed, 'h1', d1);
    const op = cards.opening(seed, 'h1', d1, 7);
    assert.ok(cards.checkOpening('h1', commitments, op));
    assert.ok(!cards.checkOpening('h1', commitments, { ...op, c: op.c === 'As' ? 'Ks' : 'As' }), '다른 카드로는 약속이 맞지 않는다');
});

test('섞기 난수는 치우치지 않는다 (첫 장 분포)', () => {
    const counts = new Array(52).fill(0);
    const deck0 = cards.newDeck();
    const seed = cards.newSeed();
    const N = 26000;
    for (let i = 0; i < N; i++) counts[deck0.indexOf(cards.shuffledDeck(seed, 'h' + i, [])[51])]++;
    const exp = N / 52;
    const chi = counts.reduce((s, c) => s + (c - exp) ** 2 / exp, 0);
    assert.ok(chi < 100, `chi-square ${chi.toFixed(1)} (자유도 51, 99.99% 기준 약 100)`);
});

test('홀카드 봉투는 본인 키로만 열리고 약속과 맞는다', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [100, 100, 100]);
    const corePub = C.importPublicJwk(engine.call('info').keys.ecdh);
    for (const p of players) {
        const env = h.envelopes[p.seat];
        assert.ok(!env.plain, '평문이 아니다');
        const payload = C.openEnvelope(p.ecdh.privateKey, corePub, h.handId, env);
        assert.strictEqual(payload.cards.length, 2);
        for (const op of payload.cards) assert.ok(cards.checkOpening(h.handId, h.commitments, op));
        const other = players[(p.seat + 1) % 3];
        assert.throws(() => C.openEnvelope(other.ecdh.privateKey, corePub, h.handId, env), '남의 키로는 못 연다');
    }
    assert.strictEqual(h.entropySeats.length, 3, '세 사람 값이 다 섞였다');
});

test('라운드가 끝나기 전에는 보드를 내주지 않는다', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [100, 100, 100]);
    const r = engine.call('board', { handId: h.handId });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /not due/);
});

test('서명이 없거나 틀린 콜은 거절, 운영 서버는 폴드·체크만', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [100, 100, 100]);
    const [p0] = players;
    let r = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: p0.seat, q: 0, action: 'CALL', amount: 0 } });
    assert.strictEqual(r.ok, false, '서명 없음');
    r = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: p0.seat, q: 0, action: 'CALL', amount: 0, sig: players[1].signAct(h.handId, 0, 'CALL', 0) } });
    assert.strictEqual(r.ok, false, '남의 서명');
    r = engine.call('act', { handId: h.handId, entry: { k: 'host', seat: p0.seat, q: 0, action: 'CALL', amount: 0 } });
    assert.strictEqual(r.ok, false, '운영 서버 콜');
    r = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: p0.seat, q: 1, action: 'CALL', amount: 0, sig: p0.signAct(h.handId, 1, 'CALL', 0) } });
    assert.strictEqual(r.ok, false, '다른 차례 번호');
    r = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: p0.seat, q: 0, action: 'CALL', amount: 0, sig: p0.signAct(h.handId, 0, 'CALL', 0), res: { action: 'CALL', amount: 2 } } });
    assert.ok(r.ok, r.error);
    r = engine.call('act', { handId: h.handId, entry: { k: 'host', seat: players[1].seat, q: 1, action: 'FOLD', reason: 'timeout' } });
    assert.ok(r.ok, r.error);
});

test('키는 판 시작 때 고정 — 판 도중에 바꿔 끼운 키로는 그 판에서 아무것도 못 한다', () => {
    const { engine, tableId, players } = setupTable(2);
    const h = start(engine, tableId, players, [100, 100]);
    const thief = makePlayer(players[0].odcId);   // 같은 회원 이름으로 다른 키 (운영 서버가 바꿔 끼운 경우)
    const sigFp = C.fingerprint(thief.sigJwk), ecdhFp = C.fingerprint(thief.ecdhJwk);
    const r = engine.call('registerKeys', { tableId, odcId: thief.odcId, sig: thief.sigJwk, ecdh: thief.ecdhJwk, proof: C.sign(thief.sig.privateKey, C.msgRegister(tableId, thief.odcId, sigFp, ecdhFp)) });
    assert.ok(r.ok && r.changed, '등록은 된다 (다음 판부터)');
    const corePub = C.importPublicJwk(engine.call('info').keys.ecdh);
    assert.throws(() => C.openEnvelope(thief.ecdh.privateKey, corePub, h.handId, h.envelopes[players[0].seat]), '이번 판 봉투는 못 연다');
    const bad = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: players[0].seat, q: 0, action: 'CALL', amount: 0, sig: thief.signAct(h.handId, 0, 'CALL', 0) } });
    assert.strictEqual(bad.ok, false, '이번 판에서는 새 키 서명이 안 먹는다');
    const good = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: players[0].seat, q: 0, action: 'CALL', amount: 0, sig: players[0].signAct(h.handId, 0, 'CALL', 0) } });
    assert.ok(good.ok, '판 시작 때 키는 그대로 유효');
});

test('미리 고른 자동 콜은 허락 서명이 있어야 하고 한 번만 쓴다', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [100, 100, 100]);
    const p0 = players[0];
    const nonce = 'n1';
    const pre = { p: 'autoCall', nonce, sig: C.sign(p0.sig.privateKey, C.msgPreAction(h.handId, 'autoCall', nonce)) };
    let r = engine.call('act', { handId: h.handId, entry: { k: 'pre', seat: p0.seat, q: 0, action: 'CALL', pre } });
    assert.ok(r.ok, r.error);
    // 같은 허락을 다시 쓰려 하면 (다른 차례라도) 거절
    engine.call('act', { handId: h.handId, entry: { k: 'act', seat: 1, q: 1, action: 'CALL', amount: 0, sig: players[1].signAct(h.handId, 1, 'CALL', 0) } });
    engine.call('act', { handId: h.handId, entry: { k: 'act', seat: 2, q: 2, action: 'RAISE', amount: 6, sig: players[2].signAct(h.handId, 2, 'RAISE', 6) } });
    r = engine.call('act', { handId: h.handId, entry: { k: 'pre', seat: p0.seat, q: 3, action: 'CALL', pre } });
    assert.strictEqual(r.ok, false);
});

/** 무작위로 한 판을 끝까지 — 회원은 서명으로, 가끔 운영 서버 폴드·퇴장 */
function playRandom(engine, h, players, rnd) {
    const core = engine.hands.get(h.handId).core;
    let guard = 0;
    for (;;) {
        if (++guard > 500) throw new Error('loop');
        const st = core.status();
        if (st === 'advance') { assert.ok(engine.call('board', { handId: h.handId }).ok); continue; }
        if (st === 'runout') { assert.ok(engine.call('runout', { handId: h.handId }).ok); continue; }
        if (st === 'showdown' || st === 'uncontested') return engine.call('finish', { handId: h.handId });
        const live = core.order.map(s => core.seats.get(s)).filter(p => !p.isFolded && !p.isAllIn);
        if (rnd() < 0.03) {
            const v = live[Math.floor(rnd() * live.length)];
            assert.ok(engine.call('act', { handId: h.handId, entry: { k: 'leave', seat: v.seat, reason: 'left' } }).ok);
            continue;
        }
        // 차례 순서는 운영 서버 몫 — 여기서는 아직 맞추지 않았거나 행동하지 않은 사람 아무나
        const cand = live.filter(p => !core.acted.has(p.seat) || p.currentBet < core.currentBet);
        const p = cand[Math.floor(rnd() * cand.length)];
        const pl = players.find(x => x.seat === p.seat);
        const canCheck = core.currentBet <= p.currentBet;
        const x = rnd();
        let action, amount = 0;
        if (x < 0.15) action = 'FOLD';
        else if (x < 0.5) action = canCheck ? 'CHECK' : 'CALL';
        else if (x < 0.85 && core.canRaise(p)) { action = 'RAISE';   // [SHORT_ALLIN_0_10_98] 모자란 올인 뒤에는 올인(→ 엔진이 콜로)만
             amount = Math.round((core.currentBet + core.bigBlind * (1 + rnd() * 6)) * 1000) / 1000; if (core.rake.unit === 1) amount = Math.round(amount); }
        else action = 'ALL_IN';
        const q = core.turns;
        let entry;
        if (rnd() < 0.1 && (action === 'FOLD' || action === 'CHECK')) entry = { k: 'host', seat: p.seat, q, action, reason: 'timeout' };
        else entry = { k: 'act', seat: p.seat, q, action, amount, sig: pl.signAct(h.handId, q, action, amount) };
        const r = engine.call('act', { handId: h.handId, entry });
        assert.ok(r.ok, `${action} ${amount}: ${r.error}`);
    }
}

function mulberry(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test('무작위 판 3000개 — 칩 보존(레이크 포함), 기록 서명·재현 검증 통과', () => {
    const rnd = mulberry(20261106);
    let showdowns = 0, uncontested = 0, rakedHands = 0;
    for (let i = 0; i < 3000; i++) {
        const n = 2 + Math.floor(rnd() * 8);
        const { engine, tableId, players } = setupTable(n);
        const stacks = players.map(() => Math.round((5 + rnd() * 300) * 10) / 10);
        const rake = i % 2 ? { percent: 4.7, minPot: 1 } : undefined;   // 반은 레이크 있는 테이블
        const h = start(engine, tableId, players, stacks, { smallBlind: 0.5, bigBlind: 1, rake });
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        if (f.type === 'showdown') showdowns++; else uncontested++;
        const rk = f.record.result.rake;
        const taken = rk ? rk.totalRake : 0;
        if (rk) {
            assert.ok(Math.abs(rk.perSeat.reduce((s, x) => s + x.fee, 0) - taken) < 1e-9, '사람별 레이크 합 = 총 레이크');
            assert.ok(rk.perSeat.every(x => x.fee >= 0 && x.fee <= x.basis + 1e-9), '낸 금액보다 많이 떼지 않는다');
            if (!rake) assert.strictEqual(taken, 0, '레이크 없는 테이블');
            else assert.ok(taken <= rk.feeBase * 0.047 + 1e-9, '규칙 비율을 넘지 않는다');
            if (taken > 0) rakedHands++;
        }
        const before = Object.values(f.record.stacksStart).reduce((s, v) => s + v, 0);
        const after = Object.values(f.record.stacksEnd).reduce((s, v) => s + v, 0);
        assert.ok(Math.abs(before - after - taken) < 1e-6, `chips ${before} → ${after} + rake ${taken}`);
        const v = verifyRecord(f.record, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    assert.ok(showdowns > 300 && uncontested > 300, `showdown ${showdowns} / uncontested ${uncontested}`);
    assert.ok(rakedHands > 300, `레이크 뗀 판 ${rakedHands}`);
});

test('기록을 고치면 검증이 실패한다', () => {
    const rnd = mulberry(7);
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [50, 50, 50]);
    const f = playRandom(engine, h, players, rnd);
    const key = engine.call('info').keys.sig;
    assert.ok(verifyRecord(f.record, f.sig, key).ok);
    const swapped = JSON.parse(JSON.stringify(f.record));
    const holes = swapped.holes[players[0].seat];
    holes[0] = holes[0] === 'As' ? 'Ks' : 'As';
    assert.strictEqual(verifyRecord(swapped, f.sig, key).ok, false, '홀카드 바꿈');
    const seed2 = JSON.parse(JSON.stringify(f.record));
    seed2.seed = cards.newSeed();
    const r2 = verifyRecord(seed2, C.sign(engine.sigKeys.privateKey, C.stableStringify(seed2)), key);
    assert.strictEqual(r2.ok, false, '씨앗 바꿈 — 엔진이 다시 서명해도 약속과 안 맞는다');
});

test('폴드승: 남은 보드 보기와 못 맞춘 베팅 반환', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [100, 100, 100]);
    const [p0, p1, p2] = players;
    let q = 0;
    const act = (p, action, amount = 0) => {
        const r = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: p.seat, q, action, amount, sig: p.signAct(h.handId, q, action, amount) } });
        q++;
        assert.ok(r.ok, r.error);
        return r;
    };
    act(p0, 'RAISE', 10);
    act(p1, 'FOLD');
    act(p2, 'FOLD');
    const f = engine.call('finish', { handId: h.handId });
    assert.ok(f.ok, f.error);
    assert.strictEqual(f.type, 'uncontested');
    assert.strictEqual(f.result.winner, p0.seat);
    assert.strictEqual(f.result.amount, 13);
    assert.strictEqual(f.peekBoard.length, 5, '프리플랍 폴드승 — 다섯 장');
    for (const op of f.peekBoard) assert.ok(cards.checkOpening(h.handId, h.commitments, op));
    assert.deepStrictEqual(f.record.stacksEnd, { 0: 103, 1: 99, 2: 98 });
});

test('키를 안 등록한 좌석: 봉투 없음, 칩이 나가는 액션 불가, 체크·폴드만', () => {
    const engine = new Engine();
    const { tableId } = engine.call('openTable', {});
    const p = makePlayer('a');
    register(engine, tableId, p);
    const r = engine.call('startHand', { tableId, handNo: 1, seats: [{ seat: 0, odcId: 'a', stack: 10 }, { seat: 1, odcId: 'b', stack: 10 }], dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2 });
    assert.ok(r.ok, r.error);
    assert.ok(r.envelopes[0] && !r.envelopes[0].plain, '키 있는 좌석은 봉투');
    assert.strictEqual(r.envelopes[1], null, '키 없는 좌석은 카드가 안 나간다');
    assert.ok(engine.call('act', { handId: r.handId, entry: { k: 'act', seat: 0, q: 0, action: 'CALL', amount: 0, sig: p.signAct(r.handId, 0, 'CALL', 0) } }).ok);
    assert.strictEqual(engine.call('act', { handId: r.handId, entry: { k: 'act', seat: 1, q: 1, action: 'RAISE', amount: 6 } }).ok, false, '서명 없는 레이즈');
    assert.ok(engine.call('act', { handId: r.handId, entry: { k: 'host', seat: 1, q: 1, action: 'CHECK', reason: 'absent' } }).ok, '운영 서버 체크');
});

test('RULES 2·5장 — 운영 모드에서 시험 설정 금지, 이상한 입력 거절', () => {
    assert.throws(() => new Engine({ allowUnsigned: true, mode: 'nitro' }), /dev mode/);
    const { engine, tableId, players } = setupTable(2);
    const base = { tableId, handNo: 1, dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2 };
    const seats = (a, b) => [{ seat: 0, odcId: players[0].odcId, stack: a }, { seat: 1, odcId: players[1].odcId, stack: b }];
    for (const [label, p] of [
        ['음수 스택', { ...base, seats: seats(-5, 10) }],
        ['NaN 스택', { ...base, seats: seats('x', 10) }],
        ['무한 스택', { ...base, seats: seats(Infinity, 10) }],
        ['0.0001 단위', { ...base, seats: seats(10.0001, 10) }],
        ['SB ≥ BB', { ...base, seats: seats(10, 10), smallBlind: 2, bigBlind: 2 }],
        ['좌석 번호', { ...base, seats: [{ seat: 99, odcId: players[0].odcId, stack: 10 }, { seat: 1, odcId: players[1].odcId, stack: 10 }] }],
        ['같은 회원 두 자리', { ...base, seats: [{ seat: 0, odcId: players[0].odcId, stack: 10 }, { seat: 1, odcId: players[0].odcId, stack: 10 }] }],
        ['좌석 없음', { ...base, seats: null }],
    ]) {
        const r = engine.call('startHand', p);
        assert.strictEqual(r.ok, false, label);
    }
    assert.ok(engine.call('startHand', { ...base, seats: seats(10, 10) }).ok, '정상 입력은 통과');
});

test('칩 단위 1(원화 방) — 무작위 판 1500개, 레이크·나눠 갖는 팟이 1원 아래로 쪼개지지 않고 칩 보존·재현 검증 통과 [CHIP_UNIT_0_10_6]', () => {
    const rnd = mulberry(20261113);
    let raked = 0, chops = 0;
    for (let i = 0; i < 1500; i++) {
        const n = 2 + Math.floor(rnd() * 8);
        const { engine, tableId, players } = setupTable(n);
        const stacks = players.map(() => Math.round(5000 + rnd() * 300000));
        const h = start(engine, tableId, players, stacks, { smallBlind: 1000, bigBlind: 2000, rake: { percent: 4.7, minPot: 0, unit: 1 } });
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        const rk = f.record.result.rake;
        assert.strictEqual(f.record.rake.unit, 1, '판 기록에 칩 단위');
        for (const v of Object.values(f.record.stacksEnd)) assert.ok(Number.isInteger(v), `정수 스택 ${v}`);
        for (const x of rk.perSeat) assert.ok(Number.isInteger(x.fee), `정수 레이크 ${x.fee}`);
        if (rk.totalRake > 0) raked++;
        if ((f.record.result.winners || []).some((w) => w.isChop)) chops++;
        const before = Object.values(f.record.stacksStart).reduce((s, v) => s + v, 0);
        const after = Object.values(f.record.stacksEnd).reduce((s, v) => s + v, 0);
        assert.strictEqual(before - after, rk.totalRake);
        const v = verifyRecord(f.record, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    assert.ok(raked > 300, `레이크 뗀 판 ${raked}`);
    assert.ok(chops > 5, `나눠 가진 판 ${chops}`);
    // 0.001·1 밖의 단위는 받지 않는다
    const { engine, tableId, players } = setupTable(2);
    const r = engine.call('startHand', { tableId, handNo: 1, seats: players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2, rake: { percent: 5, minPot: 0, unit: 10 } });
    assert.ok(!r.ok);
});

test('[RAKE_CAP_0_10_29] 레이크 상한 — 무작위 판 1000개, 판마다 레이크 ≤ 상한·칩 보존·재현 검증 통과, 상한이 기록에 남는다', () => {
    const rnd = mulberry(20261126);
    let capped = 0;
    for (let i = 0; i < 1000; i++) {
        const n = 2 + Math.floor(rnd() * 8);
        const { engine, tableId, players } = setupTable(n);
        const stacks = players.map(() => Math.round(50000 + rnd() * 900000));
        const cap = 10000;   // 5BB
        const h = start(engine, tableId, players, stacks, { smallBlind: 1000, bigBlind: 2000, rake: { percent: 5, minPot: 0, unit: 1, cap } });
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        const rk = f.record.result.rake;
        assert.strictEqual(f.record.rake.cap, cap, '판 기록 규칙에 상한');
        assert.ok(rk.totalRake <= cap, `레이크 ${rk.totalRake} ≤ 상한 ${cap}`);
        if (Math.floor(rk.feeBase * 5 / 100) > cap) { capped++; assert.strictEqual(rk.totalRake, cap, '넘으면 정확히 상한'); }
        const before = Object.values(f.record.stacksStart).reduce((s, v) => s + v, 0);
        const after = Object.values(f.record.stacksEnd).reduce((s, v) => s + v, 0);
        assert.strictEqual(before - after, rk.totalRake);
        const v = verifyRecord(f.record, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    assert.ok(capped > 50, `상한에 걸린 판 ${capped}`);
    // 상한을 고친 기록은 검증에서 걸린다
    {
        const { engine, tableId, players } = setupTable(2);
        const h = start(engine, tableId, players, [900000, 900000], { smallBlind: 1000, bigBlind: 2000, rake: { percent: 5, minPot: 0, unit: 1, cap: 10000 } });
        const f = playRandom(engine, h, players, mulberry(7));
        const forged = JSON.parse(JSON.stringify(f.record)); forged.rake.cap = 999999;
        assert.ok(!verifyRecord(forged, f.sig, engine.call('info').keys.sig).ok, '상한을 바꾼 기록은 서명이 맞지 않는다');
    }
    // 잘못된 상한 — 음수·소수(원화 방)는 받지 않는다
    const { engine, tableId, players } = setupTable(2);
    const base = { tableId, handNo: 1, seats: players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2 };
    assert.ok(!engine.call('startHand', { ...base, rake: { percent: 5, minPot: 0, unit: 1, cap: -5 } }).ok);
    assert.ok(!engine.call('startHand', { ...base, rake: { percent: 5, minPot: 0, unit: 1, cap: 2.5 } }).ok);
});

test('[SEAT_RAKE_0_10_109] 회원별 레이크 % — 무작위 1000판 칩 보존·재현 검증, 같은 %면 종전과 같은 금액, 자리별 몫은 기준×% 비율, %를 고친 기록은 걸린다', () => {
    const rnd = mulberry(20261209);
    let higher = 0;
    for (let i = 0; i < 1000; i++) {
        const n = 2 + Math.floor(rnd() * 8);
        const { engine, tableId, players } = setupTable(n);
        const stacks = players.map(() => Math.round(50000 + rnd() * 900000));
        const seatPct = {};
        players.forEach((p) => { if (rnd() < 0.5) seatPct[String(p.seat)] = 6.5; });
        const cap = rnd() < 0.3 ? 20000 : 0;
        const rake = { percent: 5, minPot: 0, unit: 1, ...(cap ? { cap } : {}), ...(Object.keys(seatPct).length ? { seatPct } : {}) };
        const h = start(engine, tableId, players, stacks, { smallBlind: 1000, bigBlind: 2000, rake });
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        const rk = f.record.result.rake;
        const before = Object.values(f.record.stacksStart).reduce((s, v) => s + v, 0);
        const after = Object.values(f.record.stacksEnd).reduce((s, v) => s + v, 0);
        assert.strictEqual(before - after, rk.totalRake, '칩 보존');
        assert.strictEqual(Math.round(rk.perSeat.reduce((s, x) => s + x.fee, 0)), Math.round(rk.totalRake), '자리 몫 합 = 총액');
        if (cap) assert.ok(rk.totalRake <= cap);
        if (Object.keys(seatPct).length) {
            assert.deepStrictEqual(f.record.rake.seatPct, seatPct, '판 기록 규칙에 회원별 %');
            // 기준이 같은 두 자리 — 6.5% 자리가 5% 자리보다 덜 내지 않는다(끝자리 1칩 차이 허용)
            const a = rk.perSeat.find((x) => x.pct === 6.5 && x.basis > 0), b = rk.perSeat.find((x) => x.pct === 5 && a && x.basis === a.basis);
            if (a && b && rk.totalRake > 10) { assert.ok(a.fee + 1 >= b.fee); if (a.fee > b.fee) higher++; }
        }
        const v = verifyRecord(f.record, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    // 모든 자리 % 가 테이블 % 와 같으면 종전 계산과 같은 금액 — 같은 판 상태에서 두 계산을 직접 비교(무작위 베팅 2000가지)
    {
        const r = mulberry(4242);
        for (let i = 0; i < 2000; i++) {
            const n = 2 + Math.floor(r() * 8);
            const { engine, tableId, players } = setupTable(n);
            const h = start(engine, tableId, players, players.map(() => 10000000), { smallBlind: 1000, bigBlind: 2000, rake: { percent: 5, minPot: 0, unit: 1, ...(r() < 0.3 ? { cap: 20000 } : {}) } });
            const core = engine.hands.get(h.handId).core;
            for (const p of core.seats.values()) p.totalHandBet = r() < 0.2 ? 0 : Math.round(r() * 300000);
            const base = r() < 0.5 ? null : Math.round(r() * 500000);
            const plain = core._rakeFor(base);
            core.rake.seatPct = {}; for (const p of core.seats.values()) core.rake.seatPct[String(p.seat)] = 5;
            const same = core._rakeFor(base);
            delete core.rake.seatPct;
            assert.strictEqual(same.totalRake, plain.totalRake, `총액 같음 #${i}`);
            assert.strictEqual(Math.abs(same.effectiveRate - plain.effectiveRate) < 1e-12, true);
            same.perSeat.forEach((x, k) => assert.ok(Math.abs(x.fee - plain.perSeat[k].fee) <= 1, `자리 몫 끝자리 1칩 안 #${i}`));
        }
    }
    // %를 고친 기록은 서명이 맞지 않는다
    {
        const { engine, tableId, players } = setupTable(2);
        const h = start(engine, tableId, players, [900000, 900000], { smallBlind: 1000, bigBlind: 2000, rake: { percent: 5, minPot: 0, unit: 1, seatPct: { [players[0].seat]: 6.5 } } });
        const f = playRandom(engine, h, players, mulberry(9));
        const forged = JSON.parse(JSON.stringify(f.record)); forged.rake.seatPct[String(players[0].seat)] = 0;
        assert.ok(!verifyRecord(forged, f.sig, engine.call('info').keys.sig).ok);
    }
    // 잘못된 값 — 범위 밖·판에 없는 자리
    const { engine, tableId, players } = setupTable(2);
    const base = { tableId, handNo: 1, seats: players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2 };
    assert.ok(!engine.call('startHand', { ...base, rake: { percent: 5, minPot: 0, seatPct: { [players[0].seat]: 25 } } }).ok);
    assert.ok(!engine.call('startHand', { ...base, rake: { percent: 5, minPot: 0, seatPct: { 99: 6.5 } } }).ok);
    assert.ok(!engine.call('startHand', { ...base, rake: { percent: 5, minPot: 0, seatPct: { [players[0].seat]: 6.555 } } }).ok);
    assert.ok(higher > 20, `6.5% 자리가 더 낸 판 ${higher}`);
});

test('[BOMB_POT_0_10_31] 붐팟 — 모두 앤티(모자라면 올인), 프리플랍 베팅 없이 바로 플랍, 플랍은 딜러 다음부터 · 무작위 1000판 칩 보존·재현 검증', () => {
    // 정해진 판 — 3명, 한 명은 앤티보다 칩이 적다
    {
        const { engine, tableId, players } = setupTable(3);
        const h = start(engine, tableId, players, [100, 100, 5], { bomb: 20 });
        const core = engine.hands.get(h.handId).core;
        assert.deepStrictEqual(h.antes, { [players[0].seat]: 20, [players[1].seat]: 20, [players[2].seat]: 5 }, '앤티 — 모자라면 가진 만큼');
        assert.strictEqual(core.pot, 45);
        assert.strictEqual(core.seats.get(players[2].seat).isAllIn, true);
        assert.strictEqual(core.status(), 'advance', '프리플랍 베팅 없음 — 바로 플랍');
        assert.strictEqual(core.toAct(), null);
        assert.ok(!engine.call('act', { handId: h.handId, entry: { k: 'act', seat: players[1].seat, q: core.turns, action: 'CHECK', amount: 0, sig: players[1].signAct(h.handId, core.turns, 'CHECK', 0) } }).ok, '프리플랍에는 액션을 받지 않는다');
        const b = engine.call('board', { handId: h.handId });
        assert.ok(b.ok); assert.strictEqual(b.stage, 'flop'); assert.strictEqual(b.cards.length, 3);
        const order = core.order, d = order.indexOf(players[0].seat);
        assert.strictEqual(core.toAct(), order[(d + 1) % order.length], '플랍은 딜러 다음 사람부터');
        assert.strictEqual(core.currentBet, 0);
    }
    // 앤티로 둘 다 올인 → 바로 런아웃
    {
        const { engine, tableId, players } = setupTable(2);
        const h = start(engine, tableId, players, [10, 15], { bomb: 20 });
        assert.strictEqual(engine.hands.get(h.handId).core.status(), 'runout');
    }
    const rnd = mulberry(20261131);
    let flopFirst = 0;
    for (let i = 0; i < 1000; i++) {
        const n = 2 + Math.floor(rnd() * 8);
        const { engine, tableId, players } = setupTable(n);
        const stacks = players.map(() => (rnd() < 0.15 ? Math.round(1 + rnd() * 19) : Math.round(20 + rnd() * 400)));
        const h = start(engine, tableId, players, stacks, { bomb: 20, rake: { percent: 5, minPot: 0, unit: 1 } });
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        const rec = f.record;
        assert.strictEqual(rec.bomb, 20, '판 기록에 붐팟 앤티');
        assert.deepStrictEqual(rec.blinds.sbAmount + rec.blinds.bbAmount, 0, '블라인드 없음');
        const firstAct = (rec.log || []).findIndex((e) => e.k !== 'board' && e.k !== 'runout');
        const firstBoard = (rec.log || []).findIndex((e) => e.k === 'board' || e.k === 'runout');
        if (firstAct >= 0) { assert.ok(firstBoard >= 0 && firstBoard < firstAct, '첫 액션은 보드 뒤(프리플랍 베팅 없음)'); flopFirst++; }
        for (const s of rec.seats) assert.strictEqual(rec.antes[s.seat], Math.min(rec.stacksStart[s.seat], 20));
        const before = Object.values(rec.stacksStart).reduce((a, v) => a + v, 0);
        const after = Object.values(rec.stacksEnd).reduce((a, v) => a + v, 0);
        assert.strictEqual(before - after, rec.result.rake.totalRake, '칩 보존');
        const v = verifyRecord(rec, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    assert.ok(flopFirst > 500, `액션이 있었던 판 ${flopFirst}`);
    // 앤티를 고친 기록은 검증에서 걸린다 · 잘못된 앤티는 받지 않는다
    {
        const { engine, tableId, players } = setupTable(2);
        const h = start(engine, tableId, players, [300, 300], { bomb: 20 });
        const f = playRandom(engine, h, players, mulberry(3));
        const forged = JSON.parse(JSON.stringify(f.record)); forged.bomb = 2;
        assert.ok(!verifyRecord(forged, f.sig, engine.call('info').keys.sig).ok);
    }
    const { engine, tableId, players } = setupTable(2);
    const base = { tableId, handNo: 1, seats: players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2 };
    assert.ok(!engine.call('startHand', { ...base, bomb: -5 }).ok);
    assert.ok(!engine.call('startHand', { ...base, bomb: 2.5, rake: { percent: 5, minPot: 0, unit: 1 } }).ok);
});

// ------------------------------------------------------------ [OMAHA_0_10_23] 오마하 (PLO4·PLO5, 팟 리밋, 하이만)
const HandEvaluator = require('../src/HandEvaluator');

test('[OMAHA_0_10_23] 오마하 족보 — 반드시 내 카드 2장 + 보드 3장', () => {
    // 내 카드 4장이 모두 스페이드여도 보드 스페이드가 2장이면 플러시가 아니다(홀덤이면 로열 플러시)
    const hole = ['As', 'Ks', 'Qs', 'Js'], board = ['Ts', '9s', '2d', '3c', '7h'];
    assert.strictEqual(HandEvaluator.evaluate(hole, board).rankName, HandEvaluator.evaluate(['As', 'Ks'], ['Qs', 'Js', 'Ts', '2d', '3c']).rankName, 'holdem baseline royal');
    const om = HandEvaluator.evaluate(hole, board, true);
    assert.ok(!/flush/i.test(om.rankName), 'omaha: no flush with only two spades on board → ' + om.rankName);
    // 보드 하트 4장 + 내 하트 1장 → 오마하는 플러시가 아니다(내 카드 2장 필요)
    const om2 = HandEvaluator.evaluate(['Ah', '2c', '3d', '4s'], ['Kh', 'Qh', 'Jh', 'Th', '9c'], true);
    assert.ok(!/flush/i.test(om2.rankName), 'omaha: one heart in hand is not a flush → ' + om2.rankName);
    // 보드 페어 + 내 카드 페어 → 풀하우스는 홀 2 + 보드 3 으로만
    const om3 = HandEvaluator.evaluate(['8h', '8d', '2c', '3s'], ['8c', 'Kd', 'Kh', '4c', '9s'], true);
    assert.ok(/full/i.test(om3.rankName), 'omaha full house 888KK → ' + om3.rankName);
    assert.strictEqual(om3.bestCards.length, 5);
});

test('[OMAHA_0_10_23] 팟 리밋 — 프리플랍 1/2 첫 레이즈 최대 7, 큰 레이즈는 한도까지, 한도를 넘는 올인은 한도까지 레이즈', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [1000, 1000, 1000], { game: 'plo4' });
    const core = engine.hands.get(h.handId).core;
    assert.strictEqual(core.game, 'plo4');
    for (const p of core.seats.values()) assert.strictEqual(p.hole.length, 4, '홀카드 4장');
    const first = core.seats.get(players[0].seat);   // 3명: 딜러(0) 먼저(UTG) — SB 1, BB 2
    assert.strictEqual(core.maxRaiseTo(first), 7, 'pot raise to 7');
    const q = core.turns, pl = players[0];
    const r = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: pl.seat, q, action: 'RAISE', amount: 500, sig: pl.signAct(h.handId, q, 'RAISE', 500) } });
    assert.ok(r.ok, r.error);
    assert.strictEqual(core.currentBet, 7, '500 → 한도 7');
    // 다음 사람(SB) 올인 → 팟 한도까지 레이즈: 팟 10(1+2+7), 콜 6 → 7 + 10 + 6 = 23
    const sb = players[1], q2 = core.turns;
    const r2 = engine.call('act', { handId: h.handId, entry: { k: 'act', seat: sb.seat, q: q2, action: 'ALL_IN', amount: 0, sig: sb.signAct(h.handId, q2, 'ALL_IN', 0) } });
    assert.ok(r2.ok, r2.error);
    assert.strictEqual(core.currentBet, 23, 'all-in → pot raise to 23');
    assert.ok(!core.seats.get(sb.seat).isAllIn, '칩이 남는다');
});

test('[OMAHA_0_10_23] PLO5 — 홀카드 5장, 카드가 모자란 인원(9명)은 거절', () => {
    const a = setupTable(6);
    const h = start(a.engine, a.tableId, a.players, a.players.map(() => 500), { game: 'plo5' });
    for (const p of a.engine.hands.get(h.handId).core.seats.values()) assert.strictEqual(p.hole.length, 5);
    const b = setupTable(9);
    const r = b.engine.call('startHand', { tableId: b.tableId, handNo: 1, seats: b.players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })),
        dealer: 0, sb: 1, bb: 2, smallBlind: 1, bigBlind: 2, peek: true, game: 'plo5' });
    assert.ok(!r.ok && /not enough cards/.test(r.error), r.error);
    const c = setupTable(2);
    const r3 = c.engine.call('startHand', { tableId: c.tableId, handNo: 1, seats: c.players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })),
        dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2, game: 'stud' });
    assert.ok(!r3.ok && /unknown game/.test(r3.error));
});

test('[OMAHA_0_10_23] 오마하 무작위 판 2000개(PLO4·PLO5, 팟 리밋) — 베팅이 팟 한도를 넘지 않고, 칩 보존·기록 재현 검증 통과', () => {
    const rnd = mulberry(20261119);
    let showdowns = 0;
    for (let i = 0; i < 2000; i++) {
        const game = i % 3 === 2 ? 'plo5' : 'plo4';
        const n = 2 + Math.floor(rnd() * (game === 'plo5' ? 7 : 9));
        const { engine, tableId, players } = setupTable(n);
        const stacks = players.map(() => Math.round((5 + rnd() * 300) * 10) / 10);
        const rake = i % 2 ? { percent: 4.7, minPot: 1 } : undefined;
        const h = start(engine, tableId, players, stacks, { smallBlind: 0.5, bigBlind: 1, rake, game });
        const core = engine.hands.get(h.handId).core;
        // 액션마다 팟 한도 확인: 한 라운드 베팅이 직전 「현재 베팅 + 팟 + 콜」을 넘지 않는다
        const realApply = core.apply.bind(core);
        core.apply = (e) => {
            const p = core.seats.get(e.seat);
            const lim = p ? core.maxRaiseTo(p) : Infinity;
            const out = realApply(e);
            if (p) assert.ok(p.currentBet <= lim + 1e-9, `bet ${p.currentBet} over pot limit ${lim}`);
            return out;
        };
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        assert.strictEqual(f.record.game, game, '판 기록에 게임');
        if (f.type === 'showdown') { showdowns++; for (const s of Object.values(f.record.holes || {})) if (Array.isArray(s) && s.length) assert.strictEqual(s.length, game === 'plo5' ? 5 : 4); }
        const taken = f.record.result.rake ? f.record.result.rake.totalRake : 0;
        const before = Object.values(f.record.stacksStart).reduce((s, v) => s + v, 0);
        const after = Object.values(f.record.stacksEnd).reduce((s, v) => s + v, 0);
        assert.ok(Math.abs(before - after - taken) < 1e-6, `chips ${before} → ${after} + rake ${taken}`);
        const v = verifyRecord(f.record, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    assert.ok(showdowns > 200, 'showdowns ' + showdowns);
});
