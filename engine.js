/* 3 Patti engine: deck, hand evaluation, comparison, strength percentile. */
(function (root) {
  'use strict';
  var SUITS = ['s', 'h', 'd', 'c'];
  var SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
  var RANK_LBL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  var CAT_NAMES = ['', 'High Card', 'Pair', 'Color', 'Sequence', 'Pure Sequence', 'Trail'];

  function rankLabel(r) { return RANK_LBL[r] || String(r); }

  function newDeck() {
    var d = [];
    for (var s = 0; s < 4; s++) for (var r = 2; r <= 14; r++) d.push({ r: r, s: SUITS[s] });
    return d;
  }

  function shuffle(a) {
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  // Returns { cat: 1..6, tb: [..], score: number, name: string }
  function evaluate(cards) {
    var r = cards.map(function (c) { return c.r; }).sort(function (a, b) { return b - a; });
    var flush = cards[0].s === cards[1].s && cards[1].s === cards[2].s;
    var cat, tb;
    var seqVal = 0;
    if (r[0] === 14 && r[1] === 13 && r[2] === 12) seqVal = 15;       // A-K-Q is the top run
    else if (r[0] === 14 && r[1] === 3 && r[2] === 2) seqVal = 14;    // A-2-3 is second
    else if (r[0] - 1 === r[1] && r[1] - 1 === r[2]) seqVal = r[0];  // K-Q-J = 13 ... 4-3-2 = 4

    if (r[0] === r[1] && r[1] === r[2]) { cat = 6; tb = [r[0]]; }
    else if (seqVal && flush) { cat = 5; tb = [seqVal]; }
    else if (seqVal) { cat = 4; tb = [seqVal]; }
    else if (flush) { cat = 3; tb = r.slice(); }
    else if (r[0] === r[1] || r[1] === r[2]) {
      cat = 2;
      var pr = r[1];
      var kick = r[0] === r[1] ? r[2] : r[0];
      tb = [pr, kick];
    } else { cat = 1; tb = r.slice(); }

    var score = cat;
    for (var i = 0; i < 3; i++) score = score * 16 + (tb[i] || 0);
    var name = CAT_NAMES[cat];
    if (cat === 6) name = 'Trail of ' + rankLabel(tb[0]) + 's';
    else if (cat === 2) name = 'Pair of ' + rankLabel(tb[0]) + 's';
    else if (cat === 1) name = rankLabel(tb[0]) + ' High';
    else if (cat === 3) name = 'Color, ' + rankLabel(tb[0]) + ' High';
    else if (cat === 4 || cat === 5) {
      var top = seqVal === 15 ? 'A-K-Q' : seqVal === 14 ? 'A-2-3' : rankLabel(seqVal) + '-' + rankLabel(seqVal - 1) + '-' + rankLabel(seqVal - 2);
      name = CAT_NAMES[cat] + ' ' + top;
    }
    return { cat: cat, tb: tb, score: score, name: name };
  }

  function compare(a, b) { return evaluate(a).score - evaluate(b).score; }

  // Percentile table over all C(52,3) = 22100 hands.
  var sortedScores = null;
  function buildTable() {
    var d = newDeck(), arr = [];
    for (var i = 0; i < 52; i++) for (var j = i + 1; j < 52; j++) for (var k = j + 1; k < 52; k++)
      arr.push(evaluate([d[i], d[j], d[k]]).score);
    arr.sort(function (a, b) { return a - b; });
    sortedScores = arr;
  }
  // Fraction of all hands this hand beats (0..1).
  function strength(cards) {
    if (!sortedScores) buildTable();
    var s = evaluate(cards).score, lo = 0, hi = sortedScores.length;
    while (lo < hi) { var m = (lo + hi) >> 1; if (sortedScores[m] < s) lo = m + 1; else hi = m; }
    return lo / sortedScores.length;
  }

  var api = {
    SUIT_SYM: SUIT_SYM, CAT_NAMES: CAT_NAMES, rankLabel: rankLabel,
    newDeck: newDeck, shuffle: shuffle, evaluate: evaluate, compare: compare, strength: strength
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TP = api;
})(this);
