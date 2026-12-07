// [BADUGI_0_10_96] 바둑이 — 족보, 한국식 베팅(삥·따당·하프, 체크·콜 뒤 레이즈 없음), 카드 바꾸기 서명·봉투, 덱 다시 섞기, 무작위 판 재현
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Engine = require('../src/Engine');
const C = require('../src/crypto');
const cards = require('../src/cards');
const Badugi = require('../src/BadugiEvaluator');
const { verifyRecord } = require('../src/verify');

function makePlayer(odcId) {
    const sig = C.generateKeyPair();
    const ecdh = C.generateKeyPair();
    return {
        odcId: String(odcId), sig, ecdh,
        sigJwk: C.publicJwk(sig.publicKey), ecdhJwk: C.publicJwk(ecdh.publicKey),
        signAct(handId, q, action, amount) { return C.sign(sig.privateKey, C.msgAction(handId, q, action, amount)); },
        signDraw(handId, q, discard) { return C.sign(sig.privateKey, C.msgDraw(handId, q, [...discard].sort((a, b) => a - b))); },
    };
}

function setupTable(n) {
    const engine = new Engine({});
    const { tableId, seedCommit } = engine.call('openTable', {});
    const players = [];
    for (let i = 0; i < n; i++) {
        const p = makePlayer(500 + i);
        p.seat = i;
        const sigFp = C.fingerprint(p.sigJwk), ecdhFp = C.fingerprint(p.ecdhJwk);
        assert.ok(engine.call('registerKeys', { tableId, odcId: p.odcId, sig: p.sigJwk, ecdh: p.ecdhJwk, proof: C.sign(p.sig.privateKey, C.msgRegister(tableId, p.odcId, sigFp, ecdhFp)) }).ok);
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
        dealer: players[0].seat, sb: players[1].seat, bb: players[players.length > 2 ? 2 : 0].seat,
        smallBlind: 1, bigBlind: 2, game: 'badugi', strictOrder: true, ...extra,
    });
    assert.ok(r.ok, r.error);
    return r;
}

function openHole(engine, p, handId, env) {
    return C.openEnvelope(p.ecdh.privateKey, C.importPublicJwk(engine.call('info').keys.ecdh), handId, env);
}

function act(engine, h, pl, action, amount = 0) {
    const core = engine.hands.get(h.handId).core, q = core.turns;
    return engine.call('act', { handId: h.handId, entry: { k: 'act', seat: pl.seat, q, action, amount, sig: pl.signAct(h.handId, q, action, amount) } });
}

function draw(engine, h, pl, discard) {
    const core = engine.hands.get(h.handId).core, q = core.turns;
    return engine.call('act', { handId: h.handId, entry: { k: 'act', seat: pl.seat, q, action: 'DRAW', discard, sig: pl.signDraw(h.handId, q, discard) } });
}

test('[BADUGI_0_10_96] 족보 — 장수가 먼저, 같으면 높은 카드부터 낮은 쪽, 이름', () => {
    const e = (c) => Badugi.evaluate(c);
    assert.strictEqual(e(['As', '2h', '3d', '4c']).rankName, 'golf');
    assert.strictEqual(e(['As', '2h', '3d', '5c']).rankName, 'second');
    assert.strictEqual(e(['As', '2h', '4d', '5c']).rankName, 'third');
    assert.ok(e(['As', '2h', '3d', '4c']).score > e(['As', '2h', '3d', '5c']).score);
    assert.ok(e(['As', '2h', '3d', '5c']).score > e(['As', '2h', '4d', '5c']).score);
    assert.ok(e(['7s', '5h', '3d', 'Ac']).score > e(['7s', '5h', '4d', 'Ac']).score, '7-5-3-A > 7-5-4-A');
    assert.ok(e(['Ks', 'Qh', 'Jd', 'Tc']).score > e(['As', '2s', '3d', '4c']).score, 'K 메이드 > 베이스');
    const base = e(['As', '2s', '3d', '4c']);
    assert.strictEqual(base.rankName, 'base');
    assert.deepStrictEqual(base.ranks, [4, 3, 1], '같은 무늬 A·2 중 A 를 남긴다');
    assert.strictEqual(base.description, 'Base 4-3-A');
    assert.strictEqual(e(['As', 'Ah', 'Ad', 'Ac']).rankName, 'nobase', '같은 숫자 4장 = 1장');
    assert.strictEqual(e(['2s', '3s', '4h', '5h']).rankName, 'twobase');
    assert.strictEqual(e(['8s', '5h', '3d', '2c']).score, e(['8h', '5s', '3c', '2d']).score, '무늬 순서 없음 — 비김');
    assert.ok(e(['Ts', '9h', '8d', '7c']).score > e(['Ts', '9h', '8d', '8c']).score, '메이드 > 같은 숫자 섞인 베이스');
});

test('[BADUGI_0_10_96] 시작 — 4장·앤티(SB)·블라인드 없음·딜러 다음 먼저, 붐팟·7인 거절', () => {
    const { engine, tableId, players } = setupTable(4);
    const h = start(engine, tableId, players, [100, 100, 100, 0.5]);
    const core = engine.hands.get(h.handId).core;
    assert.strictEqual(core.stage, 'bet1');
    assert.strictEqual(core.currentBet, 0);
    assert.strictEqual(core.pot, 3.5, '앤티 1×3 + 모자란 0.5');
    assert.ok(core.seats.get(3).isAllIn, '앤티로 올인');
    assert.strictEqual(core.toAct(), 1, '딜러(0) 다음');
    for (const p of players) {
        const op = openHole(engine, p, h.handId, h.envelopes[p.seat]);
        assert.strictEqual(op.cards.length, 4);
        for (const c of op.cards) assert.ok(cards.checkOpening(h.handId, h.commitments, c), '카드 약속과 맞음');
    }
    const t7 = setupTable(7);
    const r7 = t7.engine.call('startHand', { tableId: t7.tableId, handNo: 1, seats: t7.players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 1, bb: 2, smallBlind: 1, bigBlind: 2, game: 'badugi' });
    assert.ok(!r7.ok && /6 seats/.test(r7.error), r7.error);
    const tb = setupTable(3);
    const rb = tb.engine.call('startHand', { tableId: tb.tableId, handNo: 1, seats: tb.players.map((p) => ({ seat: p.seat, odcId: p.odcId, stack: 100 })), dealer: 0, sb: 1, bb: 2, smallBlind: 1, bigBlind: 2, game: 'badugi', bomb: 20 });
    assert.ok(!rb.ok && /bomb/.test(rb.error), rb.error);
});

test('[BADUGI_0_10_96] 한국식 베팅 — 삥 = BB, 하프 한도, 체크·콜한 사람은 그 라운드에 다시 못 올림', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [1000, 1000, 1000]);
    const core = engine.hands.get(h.handId).core;
    // 팟 3(앤티). 1번 체크 → 2번 삥 2 → 0번 하프 = 2 + (5 + 2) / 2 = 5.5
    assert.ok(act(engine, h, players[1], 'CHECK').ok);
    assert.ok(act(engine, h, players[2], 'BET', 2).ok);
    assert.strictEqual(core.currentBet, 2);
    assert.strictEqual(core.maxRaiseTo(core.seats.get(0)), 5.5, '하프');
    assert.ok(act(engine, h, players[0], 'RAISE', 999).ok, '한도보다 크면 하프까지');
    assert.strictEqual(core.currentBet, 5.5);
    // 1번은 체크했으므로 올리지 못한다 — 레이즈 거절, 올인은 콜로
    const bad = act(engine, h, players[1], 'RAISE', 9);
    assert.ok(!bad.ok && /cannot raise/.test(bad.error), bad.error);
    const ai = act(engine, h, players[1], 'ALL_IN');
    assert.ok(ai.ok, ai.error);
    assert.strictEqual(ai.res.action, 'CALL');
    assert.strictEqual(core.seats.get(1).currentBet, 5.5);
    // 2번(삥) 은 체크·콜을 안 했으니 따당 가능: 5.5 × 2 = 11
    assert.ok(act(engine, h, players[2], 'RAISE', 11).ok);
    assert.strictEqual(core.currentBet, 11);
});

test('[BADUGI_0_10_96] 카드 바꾸기 — 회원 서명만, 운영 서버는 안 바꿈만, 남의 카드·없는 카드 거절, 새 카드는 본인 봉투로', () => {
    const { engine, tableId, players } = setupTable(3);
    const h = start(engine, tableId, players, [100, 100, 100]);
    const core = engine.hands.get(h.handId).core;
    for (const p of [players[1], players[2], players[0]]) assert.ok(act(engine, h, p, 'CHECK').ok);
    assert.strictEqual(core.status(), 'advance');
    const b = engine.call('board', { handId: h.handId });
    assert.ok(b.ok && b.stage === 'draw1' && b.cards.length === 0, JSON.stringify(b));
    assert.strictEqual(core.toAct(), 1);
    const p1 = players[1], mine = core.seats.get(1).hole.slice();
    // 남의 서명·남의 카드·운영 서버 바꾸기
    const q = core.turns;
    assert.ok(!engine.call('act', { handId: h.handId, entry: { k: 'act', seat: 1, q, action: 'DRAW', discard: [mine[0]], sig: players[2].signDraw(h.handId, q, [mine[0]]) } }).ok, '남의 서명');
    const other = core.seats.get(2).hole[0];
    assert.ok(!engine.call('act', { handId: h.handId, entry: { k: 'act', seat: 1, q, action: 'DRAW', discard: [other], sig: p1.signDraw(h.handId, q, [other]) } }).ok, '남의 카드');
    assert.ok(!engine.call('act', { handId: h.handId, entry: { k: 'host', seat: 1, q, action: 'DRAW', discard: [mine[0]] } }).ok, '운영 서버는 바꿀 수 없다');
    assert.ok(!engine.call('act', { handId: h.handId, entry: { k: 'act', seat: 1, q, action: 'BET', amount: 2, sig: p1.signAct(h.handId, q, 'BET', 2) } }).ok, '바꾸기 단계에 벳 없음');
    // 두 장 바꾸기
    const r = draw(engine, h, p1, [mine[1], mine[3]]);
    assert.ok(r.ok, r.error);
    assert.deepStrictEqual({ seat: r.draw.seat, n: r.draw.n }, { seat: 1, n: 2 });
    const op = openHole(engine, p1, h.handId, r.draw.envelope);
    assert.strictEqual(op.cards.length, 4);
    assert.strictEqual(op.cards[0].i, mine[0], '안 버린 자리는 그대로');
    assert.notStrictEqual(op.cards[1].i, mine[1]);
    for (const c of op.cards) assert.ok(cards.checkOpening(h.handId, h.commitments, c), '새 카드도 판 시작 때 약속과 맞다');
    assert.throws(() => openHole(engine, players[2], h.handId, r.draw.envelope), '남은 봉투를 못 연다');
    // 운영 서버의 안 바꿈(시간 초과)
    const q2 = core.turns;
    const pat = engine.call('act', { handId: h.handId, entry: { k: 'host', seat: 2, q: q2, action: 'DRAW', discard: [], reason: 'timeout' } });
    assert.ok(pat.ok && pat.draw.n === 0, pat.error);
    assert.ok(draw(engine, h, players[0], []).ok, '스스로 안 바꿈(패트)');
    assert.strictEqual(core.status(), 'advance');
    assert.strictEqual(engine.call('board', { handId: h.handId }).stage, 'bet2');
});

/** 무작위 바둑이 한 판 — 차례는 엔진 순서(strictOrder) */
function playRandom(engine, h, players, rnd) {
    const core = engine.hands.get(h.handId).core;
    let guard = 0;
    for (;;) {
        if (++guard > 800) throw new Error('loop');
        const st = core.status();
        if (st === 'advance') { assert.ok(engine.call('board', { handId: h.handId }).ok); continue; }
        if (st === 'showdown' || st === 'uncontested') return engine.call('finish', { handId: h.handId });
        assert.strictEqual(st, 'continue');
        const seat = core.toAct();
        const p = core.seats.get(seat), pl = players.find((x) => x.seat === seat);
        if (core.isDrawing()) {
            if (rnd() < 0.1) { assert.ok(engine.call('act', { handId: h.handId, entry: { k: 'host', seat, q: core.turns, action: 'DRAW', discard: [], reason: 'timeout' } }).ok); continue; }
            const d = p.hole.filter(() => rnd() < 0.55);
            const r = draw(engine, h, pl, d);
            assert.ok(r.ok, r.error);
            continue;
        }
        if (rnd() < 0.02 && !p.isAllIn) { assert.ok(engine.call('act', { handId: h.handId, entry: { k: 'leave', seat, reason: 'left' } }).ok); continue; }
        const canCheck = core.currentBet <= p.currentBet;
        const x = rnd();
        let action, amount = 0;
        if (x < 0.12) action = 'FOLD';
        else if (x < 0.55 || core.noRaise.has(seat)) action = canCheck ? 'CHECK' : 'CALL';
        else if (x < 0.75) { action = canCheck ? 'BET' : 'RAISE'; amount = core.currentBet ? core.currentBet * 2 : core.bigBlind; }   // 삥·따당
        else if (x < 0.95) { action = canCheck ? 'BET' : 'RAISE'; amount = core.maxRaiseTo(p); }   // 하프
        else action = 'ALL_IN';
        if (core.rake.unit === 1) amount = Math.round(amount);
        const r = act(engine, h, pl, action, amount);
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

test('[BADUGI_0_10_96] 무작위 판 2000개 — 하프 한도, 카드 중복 없음, 다시 섞기, 칩 보존, 판 기록 재현', () => {
    const rnd = mulberry(20261204);
    let showdowns = 0, reshuffled = 0, draws = 0;
    for (let i = 0; i < 2000; i++) {
        const n = 2 + Math.floor(rnd() * 5);
        const { engine, tableId, players } = setupTable(n);
        const krw = i % 4 === 3;
        const stacks = players.map(() => krw ? Math.round(500 + rnd() * 20000) : Math.round((3 + rnd() * 300) * 10) / 10);
        const rake = i % 2 ? { percent: 5, minPot: 1, ...(krw ? { unit: 1 } : {}) } : (krw ? { percent: 0, minPot: 0, unit: 1 } : undefined);
        const h = start(engine, tableId, players, stacks, krw ? { smallBlind: 50, bigBlind: 100, rake } : { smallBlind: 0.5, bigBlind: 1, rake });
        const core = engine.hands.get(h.handId).core;
        const realApply = core.apply.bind(core);
        core.apply = (e) => {
            const p = core.seats.get(Number(e.seat));
            const lim = p && core.isBetting() ? core.maxRaiseTo(p) : Infinity;
            const out = realApply(e);
            if (p) assert.ok(p.currentBet <= lim + 1e-9, `bet ${p.currentBet} over half limit ${lim}`);
            // 살아 있는 패와 버린 더미·남은 덱에 같은 카드가 두 번 있지 않다
            const held = [...core.seats.values()].filter((x) => !x.isFolded).flatMap((x) => x.hole);
            assert.strictEqual(new Set(held).size, held.length, 'duplicate card in hands');
            return out;
        };
        const f = playRandom(engine, h, players, rnd);
        assert.ok(f.ok, f.error);
        assert.strictEqual(f.record.game, 'badugi');
        if (core.reshuffles) reshuffled++;
        draws += f.record.log.filter((e) => e.action === 'DRAW').length;
        if (f.type === 'showdown') {
            showdowns++;
            for (const s of Object.values(f.record.holes)) assert.strictEqual(s.length, 4);
            assert.ok(f.result.hands.every((x) => /^(Golf|Second|Third|Made|Base|Two-base|No-base) /.test(x.handRank)), JSON.stringify(f.result.hands));
        }
        const taken = f.record.result.rake ? f.record.result.rake.totalRake : 0;
        const before = Object.values(f.record.stacksStart).reduce((s, v) => s + v, 0);
        const after = Object.values(f.record.stacksEnd).reduce((s, v) => s + v, 0);
        assert.ok(Math.abs(before - after - taken) < 1e-6, `chips ${before} → ${after} + rake ${taken}`);
        const v = verifyRecord(f.record, f.sig, engine.call('info').keys.sig);
        assert.ok(v.ok, v.errors.join('; '));
    }
    assert.ok(showdowns > 300, 'showdowns ' + showdowns);
    assert.ok(reshuffled > 20, 'reshuffles ' + reshuffled);
    assert.ok(draws > 3000, 'draws ' + draws);
});

test('[BADUGI_0_10_96] 판 기록을 고치면 검증이 잡는다 — 받은 카드·버린 카드 바꿔치기', () => {
    const rnd = mulberry(7);
    for (let tries = 0; tries < 50; tries++) {
        const { engine, tableId, players } = setupTable(4);
        const h = start(engine, tableId, players, [200, 200, 200, 200]);
        const f = playRandom(engine, h, players, rnd);
        const i = f.record.log.findIndex((e) => e.action === 'DRAW' && e.g && e.g.length);
        if (i < 0) continue;
        const key = engine.call('info').keys.sig;
        const r1 = JSON.parse(JSON.stringify(f.record));
        r1.log[i].g[0] = (r1.log[i].g[0] + 1) % 52;
        assert.ok(!verifyRecord(r1, f.sig, key).ok, '받은 카드를 바꾸면 실패');
        const r2 = JSON.parse(JSON.stringify(f.record));
        r2.log[i].d = [];
        assert.ok(!verifyRecord(r2, f.sig, key).ok, '버린 카드를 바꾸면 실패');
        return;
    }
    assert.fail('no draw found');
});
