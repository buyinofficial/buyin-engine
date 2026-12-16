// [SHORT_ALLIN_0_10_98] 모자란 올인은 이미 행동한 사람에게 베팅을 다시 열지 않는다(TDA)
//   A 벳 → B 콜 → C 올인: C 올인이 제대로 된 레이즈면 A·B 모두 다시 올릴 수 있고, 모자라면 A·B 모두 콜·폴드만.
const test = require('node:test');
const assert = require('node:assert');
const Engine = require('../src/Engine');
const HandCore = require('../src/HandCore');
const C = require('../src/crypto');
const { verifyRecord } = require('../src/verify');

function player(id) {
    const sig = C.generateKeyPair(), ecdh = C.generateKeyPair();
    return { odcId: String(id), sig, ecdh, sigJwk: C.publicJwk(sig.publicKey), ecdhJwk: C.publicJwk(ecdh.publicKey) };
}

/** 3명 — 좌석 0 = 딜러(C), 1 = SB(A), 2 = BB(B). 블라인드 1/2. 프리플랍은 모두 콜·체크해 플랍에서 시작 */
function flop(stacks) {
    const engine = new Engine();
    const { tableId } = engine.call('openTable', {});
    const ps = stacks.map((_, i) => {
        const p = player(300 + i); p.seat = i;
        const sigFp = C.fingerprint(p.sigJwk), ecdhFp = C.fingerprint(p.ecdhJwk);
        assert.ok(engine.call('registerKeys', { tableId, odcId: p.odcId, sig: p.sigJwk, ecdh: p.ecdhJwk, proof: C.sign(p.sig.privateKey, C.msgRegister(tableId, p.odcId, sigFp, ecdhFp)) }).ok);
        return p;
    });
    const h = engine.call('startHand', { tableId, handNo: 1, seats: ps.map((p, i) => ({ seat: p.seat, odcId: p.odcId, stack: stacks[i] })), dealer: 0, sb: 1, bb: 2, smallBlind: 1, bigBlind: 2, strictOrder: true });
    assert.ok(h.ok, h.error);
    const core = engine.hands.get(h.handId).core;
    const act = (seat, action, amount = 0) => {
        const q = core.turns;
        assert.strictEqual(core.toAct(), seat, `차례는 좌석 ${core.toAct()}`);
        return engine.call('act', { handId: h.handId, entry: { k: 'act', seat, q, action, amount, sig: C.sign(ps[seat].sig.privateKey, C.msgAction(h.handId, q, action, amount)) } });
    };
    // 프리플랍: 딜러(0) 콜, SB(1) 콜, BB(2) 체크
    assert.ok(act(0, 'CALL').ok); assert.ok(act(1, 'CALL').ok); assert.ok(act(2, 'CHECK').ok);
    assert.ok(engine.call('board', { handId: h.handId }).ok);
    assert.strictEqual(core.toAct(), 1, '플랍 첫 차례 = 딜러 다음(A)');
    const finish = () => {
        for (let guard = 0; guard < 100; guard++) {
            const st = core.status();
            if (st === 'continue') {
                const s = core.toAct(); const p = core.seats.get(s);
                assert.ok(act(s, core.currentBet > p.currentBet ? 'CALL' : 'CHECK').ok);
            } else if (st === 'advance') assert.ok(engine.call('board', { handId: h.handId }).ok);
            else if (st === 'runout') assert.ok(engine.call('runout', { handId: h.handId }).ok);
            else break;
        }
        const f = engine.call('finish', { handId: h.handId });
        assert.ok(f.ok, f.error);
        f.key = engine.call('info').keys.sig;
        return f;
    };
    return { core, act, finish };
}
const A = 1, B = 2, Cc = 0;

test('[SHORT_ALLIN_0_10_98] A 50 벳 · B 콜 · C 모자란 올인(70) → A·B 모두 레이즈 못 함(콜·폴드만), 올인은 콜로 바뀜 · 기록 재현', () => {
    const { core, act, finish } = flop([72, 1000, 1000]);   // C 는 플랍에서 70 남음
    assert.ok(act(A, 'BET', 50).ok);
    assert.ok(act(B, 'CALL').ok);
    const r = act(Cc, 'ALL_IN');
    assert.ok(r.ok, r.error);
    assert.strictEqual(core.currentBet, 70);
    assert.strictEqual(core.canRaise(core.seats.get(A)), false, 'A 는 이미 50 에 행동 — 20 더는 제대로 된 레이즈(50)가 아니다');
    const bad = act(A, 'RAISE', 200);
    assert.strictEqual(bad.ok, false); assert.match(bad.error, /short all-in/);
    const ai = act(A, 'ALL_IN');
    assert.ok(ai.ok, ai.error);
    assert.deepStrictEqual([ai.res.action, ai.res.amount], ['CALL', 20], 'A 의 올인은 20 콜로');
    assert.strictEqual(core.canRaise(core.seats.get(B)), false, 'B 도 콜·폴드만');
    assert.strictEqual(act(B, 'RAISE', 300).ok, false);
    assert.ok(act(B, 'CALL').ok);
    assert.strictEqual(core.status(), 'advance', '모두 맞췄으니 다음 카드');
    const f = finish();
    assert.strictEqual(f.record.shortAllIn, true, '판 기록에 규칙이 남는다');
    const v = verifyRecord(f.record, f.sig, f.key); assert.deepStrictEqual(v.errors, []);
});

test('[SHORT_ALLIN_0_10_98] C 올인이 제대로 된 레이즈(150)면 A 가 콜만 해도 B 는 다시 올릴 수 있다(TDA)', () => {
    const { core, act, finish } = flop([152, 1000, 1000]);
    assert.ok(act(A, 'BET', 50).ok);
    assert.ok(act(B, 'CALL').ok);
    assert.ok(act(Cc, 'ALL_IN').ok);
    assert.strictEqual(core.currentBet, 150);
    assert.strictEqual(core.canRaise(core.seats.get(A)), true);
    assert.strictEqual(core.calculateMinRaise(), 250, '최소 레이즈 = 150 + 100');
    assert.ok(act(A, 'CALL').ok);
    assert.strictEqual(core.canRaise(core.seats.get(B)), true, 'B 는 C 의 레이즈에 아직 대답하지 않았다');
    const r = act(B, 'RAISE', 300);
    assert.ok(r.ok, r.error); assert.strictEqual(r.res.action, 'RAISE');
    assert.strictEqual(core.canRaise(core.seats.get(A)), true, 'B 의 제대로 된 레이즈 → A 다시 열림');
    const f = finish(); const v = verifyRecord(f.record, f.sig, f.key); assert.deepStrictEqual(v.errors, []);
});

test('[SHORT_ALLIN_0_10_98] 모자란 올인 뒤 아직 행동하지 않은 사람은 올릴 수 있고, 최소 레이즈는 마지막 제대로 된 레이즈 폭 기준', () => {
    const { core, act, finish } = flop([1000, 1000, 72]);   // B 가 플랍에서 70
    assert.ok(act(A, 'BET', 50).ok);
    assert.ok(act(B, 'ALL_IN').ok);             // 70 — 20 더(모자람)
    assert.strictEqual(core.canRaise(core.seats.get(Cc)), true, 'C 는 아직 행동 전');
    assert.strictEqual(core.calculateMinRaise(), 120, '최소 레이즈 = 70 + 50(옛 규칙은 70 + 20 = 90)');
    assert.ok(act(Cc, 'RAISE', 120).ok);        // 제대로 된 레이즈 → 다시 열림
    assert.strictEqual(core.canRaise(core.seats.get(A)), true);
    const f = finish(); const v = verifyRecord(f.record, f.sig, f.key); assert.deepStrictEqual(v.errors, []);
});

test('[SHORT_ALLIN_0_10_98] 모자란 올인이 쌓여 합쳐서 제대로 된 레이즈가 되면 다시 열린다', () => {
    const { core, act, finish } = flop([1000, 1000, 72]);
    const { core: c2, act: act2 } = flop([112, 1000, 72]);
    // A 50 벳 → B 70 올인(모자람) → C 110 올인(70 보다 40 더 — 모자람) → A 는 50 에서 60 더 = 제대로 된 레이즈 이상 → 다시 올릴 수 있다
    assert.ok(act2(A, 'BET', 50).ok);
    assert.ok(act2(B, 'ALL_IN').ok);
    assert.ok(act2(Cc, 'ALL_IN').ok);
    assert.strictEqual(c2.currentBet, 110);
    assert.strictEqual(c2.canRaise(c2.seats.get(A)), true, 'A 가 받은 금액 60 ≥ 50');
    // 같은 판에서 한 번만 모자란 올인이면 A 는 못 올린다
    assert.ok(act(A, 'BET', 50).ok);
    assert.ok(act(B, 'ALL_IN').ok);
    assert.ok(act(Cc, 'CALL').ok);
    assert.strictEqual(core.canRaise(core.seats.get(A)), false);
    const f = finish(); const v = verifyRecord(f.record, f.sig, f.key); assert.deepStrictEqual(v.errors, []);
});

test('[SHORT_ALLIN_0_10_98] 규칙이 없는 옛 판(0.10.97 이하 기록)은 예전대로 — 모자란 올인도 다시 열림', () => {
    const core = new HandCore({
        handId: 'old1', seed: 'x'.repeat(64), deck: require('../src/cards').shuffledDeck('x'.repeat(64), 'old1', []),
        seats: [0, 1, 2].map((s) => ({ seat: s, odcId: String(s), stack: s === 0 ? 72 : 1000 })),
        dealer: 0, sb: 1, bb: 2, smallBlind: 1, bigBlind: 2, allowUnsigned: true, strictOrder: true,
    });
    assert.strictEqual(core.shortAllIn, false);
    let q = 0;
    const go = (seat, action, amount = 0) => core.apply({ k: 'act', seat, q: q++, action, amount });
    go(0, 'CALL'); go(1, 'CALL'); go(2, 'CHECK'); core.advance();
    go(1, 'BET', 50); go(2, 'CALL'); go(0, 'ALL_IN');
    assert.strictEqual(core.canRaise(core.seats.get(1)), true);
    assert.strictEqual(core.calculateMinRaise(), 90, '옛 규칙 최소 레이즈 70 + 20');
});
