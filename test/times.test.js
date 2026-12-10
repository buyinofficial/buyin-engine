// [ACT_TIMES_0_10_103] 판 기록 times — log 줄마다 판 시작부터 ms(리플레이가 실제 간격으로). verify 는 그대로 통과(log 는 안 바뀜)
const test = require('node:test');
const assert = require('node:assert');
const Engine = require('../src/Engine');
const C = require('../src/crypto');
const { verifyRecord } = require('../src/verify');

function player(id) {
    const sig = C.generateKeyPair(), ecdh = C.generateKeyPair();
    return { odcId: String(id), sig, ecdh, sigJwk: C.publicJwk(sig.publicKey), ecdhJwk: C.publicJwk(ecdh.publicKey) };
}

test('[ACT_TIMES_0_10_103] times 길이 = log 길이 · 늘어나기만 · 기록 검증 통과', async () => {
    const engine = new Engine();
    const { tableId } = engine.call('openTable', {});
    const ps = [0, 1, 2].map((i) => {
        const p = player(500 + i); p.seat = i;
        const sigFp = C.fingerprint(p.sigJwk), ecdhFp = C.fingerprint(p.ecdhJwk);
        assert.ok(engine.call('registerKeys', { tableId, odcId: p.odcId, sig: p.sigJwk, ecdh: p.ecdhJwk, proof: C.sign(p.sig.privateKey, C.msgRegister(tableId, p.odcId, sigFp, ecdhFp)) }).ok);
        return p;
    });
    const h = engine.call('startHand', { tableId, handNo: 1, seats: ps.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 1, bb: 2, smallBlind: 1, bigBlind: 2, strictOrder: true });
    assert.ok(h.ok, h.error);
    const core = engine.hands.get(h.handId).core;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let guard = 0; guard < 100; guard++) {
        const st = core.status();
        if (st === 'continue') {
            await wait(15);
            const s = core.toAct(), p = core.seats.get(s), q = core.turns;
            const action = core.currentBet > p.currentBet ? 'CALL' : 'CHECK';
            assert.ok(engine.call('act', { handId: h.handId, entry: { k: 'act', seat: s, q, action, amount: 0, sig: C.sign(ps[s].sig.privateKey, C.msgAction(h.handId, q, action, 0)) } }).ok);
        } else if (st === 'advance') assert.ok(engine.call('board', { handId: h.handId }).ok);
        else break;
    }
    const f = engine.call('finish', { handId: h.handId });
    assert.ok(f.ok, f.error);
    const rec = f.record;
    assert.ok(Array.isArray(rec.times), 'times 있음');
    assert.strictEqual(rec.times.length, rec.log.length);
    for (let i = 1; i < rec.times.length; i++) assert.ok(rec.times[i] >= rec.times[i - 1], '시각은 늘어나기만');
    assert.ok(rec.times[0] >= 10, '첫 액션은 기다린 만큼 뒤');
    const v = verifyRecord(rec, f.sig, engine.call('info').keys.sig);
    assert.ok(v.ok, v.errors.join(', '));
});
