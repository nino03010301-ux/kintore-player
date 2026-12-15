/* ぬけ道ナビ：道の計算（画面とは別。テストでも使う） */
(function (root) {
  'use strict';

  var EXCLUDE_HW = /^(motorway|motorway_link|construction|proposed|raceway|bus_guideway|escape|platform|corridor|elevator|abandoned|disused|razed|bus_stop|rest_area|services)$/;
  var EXCLUDE_SERVICE = /^(parking_aisle|driveway|drive-through|parking)$/;
  var MAJOR = /^(trunk|trunk_link|primary|primary_link|secondary|secondary_link)$/;
  var MID = /^(tertiary|tertiary_link)$/;
  var NARROW = /^(footway|path|alley|service|track|living_street|pedestrian|cycleway|bridleway)$/;
  var WALK_M_PER_MIN = 70; // 混雑時も考えて少しゆっくり（時速4.2km）

  /* Overpass に送る問い合わせ文 */
  function overpassQuery(lat, lon, r) {
    var a = '(around:' + r + ',' + lat.toFixed(6) + ',' + lon.toFixed(6) + ')';
    var a2 = '(around:' + (r + 800) + ',' + lat.toFixed(6) + ',' + lon.toFixed(6) + ')';
    return '[out:json][timeout:90];' +
      '(way["highway"]["area"!="yes"]["motorroad"!="yes"]' + a + ';);' +
      'out body qt;>;out skel qt;' +
      '(node["railway"~"^(station|halt)$"]' + a2 + ';node["railway"="subway_entrance"]' + a + ';);' +
      'out body qt;';
  }

  /* Overpass の返事を小さくまとめる（スマホに保存する形） */
  function compact(json) {
    var ways = [], nodes = {}, stations = [], entrances = [];
    var els = (json && json.elements) || [];
    for (var i = 0; i < els.length; i++) {
      var e = els[i];
      if (e.type === 'node') {
        if (e.tags && /^(station|halt)$/.test(e.tags.railway || '')) {
          stations.push([e.id, e.lat, e.lon, e.tags.name || e.tags['name:ja'] || '駅']);
        } else if (e.tags && e.tags.railway === 'subway_entrance') {
          entrances.push([e.id, e.lat, e.lon]);
        }
        if (typeof e.lat === 'number') nodes[e.id] = [e.lat, e.lon];
      } else if (e.type === 'way' && e.tags && e.tags.highway && e.nodes && e.nodes.length > 1) {
        var t = e.tags;
        if (!walkable(t)) continue;
        ways.push([e.id, e.nodes, {
          hw: t.highway, lit: t.lit || '', name: t.name || '',
          sw: t.sidewalk || '', st: t.service || '', tun: t.tunnel || ''
        }]);
      }
    }
    var used = {};
    for (var w = 0; w < ways.length; w++) for (var k = 0; k < ways[w][1].length; k++) used[ways[w][1][k]] = 1;
    var keep = {};
    for (var id in used) if (nodes[id]) keep[id] = nodes[id];
    return { v: 1, ways: ways, nodes: keep, stations: stations, entrances: entrances };
  }

  function walkable(t) {
    var hw = t.highway;
    if (EXCLUDE_HW.test(hw)) return false;
    var foot = t.foot || '';
    var footOk = /^(yes|designated|permissive)$/.test(foot);
    if (/^(no|private|use_sidepath)$/.test(foot)) return false;
    if (!footOk && /^(no|private|customers|delivery|agricultural|forestry)$/.test(t.access || '')) return false;
    if (hw === 'service' && EXCLUDE_SERVICE.test(t.service || '') && !footOk) return false;
    if ((hw === 'trunk' || hw === 'trunk_link') && t.sidewalk === 'no' && !footOk) return false;
    if (t.indoor === 'yes' && !footOk) return false;
    if (t.construction && t.construction !== 'no') return false;
    return true;
  }

  function dist(aLat, aLon, bLat, bLon) {
    var k = Math.cos((aLat + bLat) * Math.PI / 360);
    var dx = (bLon - aLon) * 111320 * k, dy = (bLat - aLat) * 110540;
    return Math.sqrt(dx * dx + dy * dy);
  }

  /* 計算用の網目をつくる */
  function buildGraph(c) {
    var idx = new Map(), osm = [], lat = [], lon = [];
    function nodeIndex(id) {
      var i = idx.get(id);
      if (i !== undefined) return i;
      var p = c.nodes[id];
      if (!p) return -1;
      i = osm.length; idx.set(id, i); osm.push(id); lat.push(p[0]); lon.push(p[1]);
      return i;
    }
    var ea = [], eb = [], elen = [], eday = [], enight = [], ename = [], ewid = [];
    for (var w = 0; w < c.ways.length; w++) {
      var way = c.ways[w], t = way[2], f = factors(t);
      var prev = -1;
      for (var k = 0; k < way[1].length; k++) {
        var cur = nodeIndex(way[1][k]);
        if (cur < 0) { prev = -1; continue; }
        if (prev >= 0 && prev !== cur) {
          ea.push(prev); eb.push(cur);
          elen.push(Math.max(0.5, dist(lat[prev], lon[prev], lat[cur], lon[cur])));
          eday.push(f[0]); enight.push(f[1]); ename.push(t.name); ewid.push(way[0]);
        }
        prev = cur;
      }
    }
    var n = osm.length, m = ea.length;
    var deg = new Int32Array(n + 1);
    for (var e = 0; e < m; e++) { deg[ea[e] + 1]++; deg[eb[e] + 1]++; }
    for (var i = 0; i < n; i++) deg[i + 1] += deg[i];
    var start = deg.slice(), adjE = new Int32Array(m * 2), fill = deg.slice(0, n);
    for (e = 0; e < m; e++) { adjE[fill[ea[e]]++] = e; adjE[fill[eb[e]]++] = e; }
    var g = {
      n: n, m: m, osm: osm, lat: Float64Array.from(lat), lon: Float64Array.from(lon),
      ea: Int32Array.from(ea), eb: Int32Array.from(eb), elen: Float64Array.from(elen),
      eday: Float32Array.from(eday), enight: Float32Array.from(enight), ename: ename, ewid: ewid,
      adjStart: start, adjE: adjE, keyToEdge: new Map(), grid: new Map(), egrid: new Map(), cell: 0.0005
    };
    for (e = 0; e < m; e++) g.keyToEdge.set(edgeKey(g, e), e);
    for (i = 0; i < n; i++) {
      if (start[i + 1] === start[i]) continue;
      var key = Math.floor(g.lat[i] / g.cell) + ',' + Math.floor(g.lon[i] / g.cell);
      var arr = g.grid.get(key); if (!arr) g.grid.set(key, arr = []); arr.push(i);
    }
    for (e = 0; e < m; e++) {
      var ml = (g.lat[ea[e]] + g.lat[eb[e]]) / 2, mo = (g.lon[ea[e]] + g.lon[eb[e]]) / 2;
      var ek = Math.floor(ml / g.cell) + ',' + Math.floor(mo / g.cell);
      var ar = g.egrid.get(ek); if (!ar) g.egrid.set(ek, ar = []); ar.push(e);
    }
    g.stations = groupStations(g, c);
    return g;
  }

  /* 道の種類ごとの「歩きにくさ」 [昼, 夜] */
  function factors(t) {
    var hw = t.hw, lit = t.lit, day = 1, night = 1;
    if (MAJOR.test(hw)) { day = 1.2; night = 0.9; }          // 大通りは人が集まりやすい／夜は明るい
    else if (MID.test(hw)) { day = 1.05; night = 0.95; }
    else if (hw === 'steps') { day = 1.4; night = 1.8; }
    else if (hw === 'path' || hw === 'track' || hw === 'bridleway') { day = 1.05; night = 3; }
    else if (NARROW.test(hw)) { day = 0.95; night = 1.8; }   // 細い道は昼は歓迎、夜は控えめ
    else if (hw === 'residential' || hw === 'unclassified') { day = 1; night = 1.3; }
    if (lit === 'yes' || lit === '24/7' || lit === 'automatic') night = Math.min(night, 1) * 0.85;
    if (lit === 'no') night = Math.max(night, 1) * 2.5;
    if (t.tun === 'yes' && night > 1) night *= 1.2;
    return [day, night];
  }

  function edgeKey(g, e) {
    var a = g.osm[g.ea[e]], b = g.osm[g.eb[e]];
    return a < b ? a + '-' + b : b + '-' + a;
  }

  function nearestNode(g, lat, lon, maxM) {
    var cy = Math.floor(lat / g.cell), cx = Math.floor(lon / g.cell);
    var best = -1, bd = Infinity, rings = Math.ceil((maxM || 300) / 50) + 1;
    for (var r = 0; r <= rings; r++) {
      for (var y = cy - r; y <= cy + r; y++) for (var x = cx - r; x <= cx + r; x++) {
        if (Math.max(Math.abs(y - cy), Math.abs(x - cx)) !== r) continue;
        var arr = g.grid.get(y + ',' + x); if (!arr) continue;
        for (var i = 0; i < arr.length; i++) {
          var d = dist(lat, lon, g.lat[arr[i]], g.lon[arr[i]]);
          if (d < bd) { bd = d; best = arr[i]; }
        }
      }
      if (best >= 0 && bd < (r - 0.5) * 50) break;
    }
    return bd <= (maxM || 300) ? best : -1;
  }

  /* 一番近い道（地図タップ用） */
  function nearestEdge(g, lat, lon, maxM) {
    var cy = Math.floor(lat / g.cell), cx = Math.floor(lon / g.cell), best = -1, bd = Infinity;
    for (var y = cy - 2; y <= cy + 2; y++) for (var x = cx - 2; x <= cx + 2; x++) {
      var arr = g.egrid.get(y + ',' + x); if (!arr) continue;
      for (var i = 0; i < arr.length; i++) {
        var e = arr[i], d = segDist(lat, lon, g.lat[g.ea[e]], g.lon[g.ea[e]], g.lat[g.eb[e]], g.lon[g.eb[e]]);
        if (d < bd) { bd = d; best = e; }
      }
    }
    return bd <= (maxM || 30) ? best : -1;
  }

  function segDist(pLat, pLon, aLat, aLon, bLat, bLon) {
    var k = Math.cos(pLat * Math.PI / 180) * 111320, ky = 110540;
    var ax = (aLon - pLon) * k, ay = (aLat - pLat) * ky, bx = (bLon - pLon) * k, by = (bLat - pLat) * ky;
    var dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy, t = L ? -(ax * dx + ay * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    var x = ax + t * dx, y = ay + t * dy;
    return Math.sqrt(x * x + y * y);
  }

  function groupStations(g, c) {
    var groups = [];
    for (var i = 0; i < c.stations.length; i++) {
      var s = c.stations[i], name = String(s[3]).replace(/駅$/, '');
      var gr = null;
      for (var j = 0; j < groups.length; j++) {
        if (groups[j].name === name && dist(groups[j].lat, groups[j].lon, s[1], s[2]) < 600) { gr = groups[j]; break; }
      }
      if (!gr) groups.push(gr = { name: name, lat: s[1], lon: s[2], pts: [] });
      gr.pts.push([s[1], s[2]]);
    }
    for (i = 0; i < c.entrances.length; i++) {
      var en = c.entrances[i], bg = null, bd = 350;
      for (j = 0; j < groups.length; j++) {
        var d = dist(groups[j].lat, groups[j].lon, en[1], en[2]);
        if (d < bd) { bd = d; bg = groups[j]; }
      }
      if (bg) bg.pts.push([en[1], en[2]]);
    }
    for (j = 0; j < groups.length; j++) {
      var t = {};
      for (i = 0; i < groups[j].pts.length; i++) {
        var nn = nearestNode(g, groups[j].pts[i][0], groups[j].pts[i][1], 250);
        if (nn >= 0) t[nn] = 1;
      }
      groups[j].targets = Object.keys(t).map(Number);
    }
    return groups.filter(function (x) { return x.targets.length; });
  }

  /* 最短（コスト最小）の道を全方向に広げる */
  function dijkstra(g, src, costOf) {
    var n = g.n, D = new Float64Array(n).fill(Infinity), P = new Int32Array(n).fill(-1);
    var heap = new Int32Array(Math.max(16, g.m * 2 + 4)), hk = new Float64Array(heap.length), hs = 0;
    function push(v, k) {
      if (hs >= heap.length) { var nh = new Int32Array(heap.length * 2); nh.set(heap); heap = nh; var nk = new Float64Array(hk.length * 2); nk.set(hk); hk = nk; }
      var i = hs++; while (i > 0) { var p = (i - 1) >> 1; if (hk[p] <= k) break; heap[i] = heap[p]; hk[i] = hk[p]; i = p; }
      heap[i] = v; hk[i] = k;
    }
    function pop() {
      var v = heap[0], k = hk[0]; hs--; var lv = heap[hs], lk = hk[hs], i = 0;
      while (true) { var c = 2 * i + 1; if (c >= hs) break; if (c + 1 < hs && hk[c + 1] < hk[c]) c++; if (hk[c] >= lk) break; heap[i] = heap[c]; hk[i] = hk[c]; i = c; }
      heap[i] = lv; hk[i] = lk; popK = k; return v;
    }
    var popK = 0;
    D[src] = 0; push(src, 0);
    while (hs > 0) {
      var u = pop();
      if (popK > D[u]) continue;
      for (var j = g.adjStart[u]; j < g.adjStart[u + 1]; j++) {
        var e = g.adjE[j], c = costOf(e);
        if (!(c < Infinity)) continue;
        var v = g.ea[e] === u ? g.eb[e] : g.ea[e], nd = D[u] + c;
        if (nd < D[v]) { D[v] = nd; P[v] = e; push(v, nd); }
      }
    }
    return { D: D, P: P };
  }

  function pathTo(g, res, target) {
    var nodes = [target], edges = [], v = target, guard = 0;
    while (res.P[v] >= 0 && guard++ < 1e6) {
      var e = res.P[v]; edges.push(e); v = g.ea[e] === v ? g.eb[e] : g.ea[e]; nodes.push(v);
    }
    nodes.reverse(); edges.reverse();
    var len = 0; for (var i = 0; i < edges.length; i++) len += g.elen[edges[i]];
    return { nodes: nodes, edges: edges, len: len };
  }

  function bestTarget(res, targets) {
    var b = -1, bd = Infinity;
    for (var i = 0; i < targets.length; i++) if (res.D[targets[i]] < bd) { bd = res.D[targets[i]]; b = targets[i]; }
    return b;
  }

  /*
   * 道を決める
   * venue: 会場（みんなが出てくる場所） origin: 今いる場所
   * opt: { night: bool, blocked: Set(edgeKey) }
   */
  function plan(g, venue, origin, opt) {
    opt = opt || {};
    var blocked = new Uint8Array(g.m);
    if (opt.blocked) opt.blocked.forEach(function (k) { var e = g.keyToEdge.get(k); if (e !== undefined) blocked[e] = 1; });
    var vNode = nearestNode(g, venue.lat, venue.lon, 400);
    var oNode = nearestNode(g, origin.lat, origin.lon, 300);
    if (oNode < 0) return { error: 'far' };
    if (!g.stations.length) return { error: 'nostation' };

    // 1) みんなの道：会場から一番近い駅への、ふつうの最短の道
    var crowd = null, crowdSt = -1, flag = new Uint8Array(g.m);
    if (vNode >= 0) {
      var r0 = dijkstra(g, vNode, function (e) { return blocked[e] ? Infinity : g.elen[e]; });
      var bd = Infinity;
      for (var s = 0; s < g.stations.length; s++) {
        var t = bestTarget(r0, g.stations[s].targets);
        if (t >= 0 && r0.D[t] < bd) { bd = r0.D[t]; crowdSt = s; crowd = pathTo(g, r0, t); }
      }
      if (crowd) {
        var cells = new Set(), C = g.cell * 0.8;
        for (var i = 0; i < crowd.nodes.length; i++) {
          var a = crowd.nodes[i], b = crowd.nodes[Math.min(i + 1, crowd.nodes.length - 1)];
          var steps = Math.max(1, Math.ceil(dist(g.lat[a], g.lon[a], g.lat[b], g.lon[b]) / 20));
          for (var q = 0; q <= steps; q++) {
            var la = g.lat[a] + (g.lat[b] - g.lat[a]) * q / steps, lo = g.lon[a] + (g.lon[b] - g.lon[a]) * q / steps;
            cells.add(Math.floor(la / C) + ',' + Math.floor(lo / C));
          }
        }
        for (var e = 0; e < g.m; e++) {
          var ml = (g.lat[g.ea[e]] + g.lat[g.eb[e]]) / 2, mo = (g.lon[g.ea[e]] + g.lon[g.eb[e]]) / 2;
          if (cells.has(Math.floor(ml / C) + ',' + Math.floor(mo / C))) flag[e] = 1;
        }
        for (i = 0; i < crowd.edges.length; i++) flag[crowd.edges[i]] = 2;
      }
    }

    // 2) 今いる場所から、みんなの道を避けて全方向へ
    var night = !!opt.night;
    var cost = function (e) {
      if (blocked[e]) return Infinity;
      var f = night ? g.enight[e] : g.eday[e];
      if (flag[e] === 2) f *= 6; else if (flag[e] === 1) f *= 2;
      return g.elen[e] * f;
    };
    var res = dijkstra(g, oNode, cost);

    // 3) 駅の候補
    var cands = [];
    for (s = 0; s < g.stations.length; s++) {
      var tg = bestTarget(res, g.stations[s].targets);
      if (tg < 0) continue;
      var p = pathTo(g, res, tg);
      if (p.len > 4000) continue;
      var onCrowd = 0;
      for (i = 0; i < p.edges.length; i++) if (flag[p.edges[i]] === 2) onCrowd += g.elen[p.edges[i]];
      var minutes = Math.max(1, Math.round(p.len / WALK_M_PER_MIN));
      var crowded = s === crowdSt;
      cands.push({
        st: s, name: g.stations[s].name, minutes: minutes, len: Math.round(p.len), path: p,
        crowded: crowded, overlap: p.len ? onCrowd / p.len : 0,
        score: minutes + (crowded ? 10 : 0) + (p.len ? onCrowd / p.len : 0) * 6
      });
    }
    cands.sort(function (x, y) { return x.score - y.score; });
    return {
      crowd: crowd, crowdStation: crowdSt >= 0 ? g.stations[crowdSt].name : '',
      candidates: cands.slice(0, 3), all: cands, origin: oNode, venueNode: vNode
    };
  }

  /* 決めた駅へもう一度（道を外れたとき） */
  function routeTo(g, venue, origin, stIndex, opt) {
    var pl = plan(g, venue, origin, opt);
    if (pl.error) return pl;
    var all = pl.all, hit = null;
    for (var i = 0; i < all.length; i++) if (all[i].st === stIndex) hit = all[i];
    pl.chosen = hit;
    return pl;
  }

  /* 「通れない」：今いる場所の先の道を、次の交差点まで */
  function chainForward(g, path, fromIdx) {
    var keys = [];
    for (var i = fromIdx; i < path.edges.length; i++) {
      keys.push(edgeKey(g, path.edges[i]));
      var v = path.nodes[i + 1];
      if (g.adjStart[v + 1] - g.adjStart[v] > 2) break;
    }
    return keys;
  }

  /* 地図タップ：その道の両側を交差点まで */
  function chainBoth(g, e0) {
    var keys = [edgeKey(g, e0)], seen = new Set([e0]);
    [g.ea[e0], g.eb[e0]].forEach(function (v) {
      var guard = 0;
      while (g.adjStart[v + 1] - g.adjStart[v] === 2 && guard++ < 500) {
        var nx = -1;
        for (var j = g.adjStart[v]; j < g.adjStart[v + 1]; j++) if (!seen.has(g.adjE[j])) nx = g.adjE[j];
        if (nx < 0) break;
        seen.add(nx); keys.push(edgeKey(g, nx));
        v = g.ea[nx] === v ? g.eb[nx] : g.ea[nx];
      }
    });
    return keys;
  }

  /* 道からどれだけ離れているか、道のどこにいるか */
  function locateOnPath(g, path, lat, lon) {
    var best = Infinity, bi = 0;
    for (var i = 0; i < path.nodes.length - 1; i++) {
      var a = path.nodes[i], b = path.nodes[i + 1];
      var d = segDist(lat, lon, g.lat[a], g.lon[a], g.lat[b], g.lon[b]);
      if (d < best) { best = d; bi = i; }
    }
    var rest = 0;
    for (i = bi; i < path.edges.length; i++) rest += g.elen[path.edges[i]];
    return { off: best, idx: bi, rest: rest };
  }

  function isNight(date) { var h = (date || new Date()).getHours(); return h >= 18 || h < 6; }

  var api = {
    overpassQuery: overpassQuery, compact: compact, buildGraph: buildGraph, plan: plan, routeTo: routeTo,
    nearestNode: nearestNode, nearestEdge: nearestEdge, chainForward: chainForward, chainBoth: chainBoth,
    locateOnPath: locateOnPath, edgeKey: edgeKey, dist: dist, isNight: isNight, WALK: WALK_M_PER_MIN
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.NK = api;
})(this);
