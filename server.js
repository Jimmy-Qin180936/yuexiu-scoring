const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
}));

// ============ 数据存储 ============

const DATA_DIR = path.join(__dirname, 'data');
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
const SCORES_FILE = path.join(DATA_DIR, 'scores.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(EVENTS_FILE)) fs.writeFileSync(EVENTS_FILE, '{}', 'utf8');
if (!fs.existsSync(SCORES_FILE)) fs.writeFileSync(SCORES_FILE, '{}', 'utf8');

function readEvents() { return JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8')); }
function writeEvents(e) { fs.writeFileSync(EVENTS_FILE, JSON.stringify(e, null, 2), 'utf8'); }
function readScores() { return JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8')); }
function writeScores(s) { fs.writeFileSync(SCORES_FILE, JSON.stringify(s, null, 2), 'utf8'); }

// ============ API 路由 ============

/**
 * POST /api/events — 创建活动
 * Body: { name, contestants: string[], judges: string[],
 *         dimensions: {name, maxScore}[], adminPassword }
 */
app.post('/api/events', (req, res) => {
  try {
    const { name, contestants, judges, dimensions, adminPassword } = req.body;

    if (!name || !contestants?.length || !dimensions?.length) {
      return res.status(400).json({ error: '请填写完整的活动信息' });
    }

    // 验证维度
    for (const d of dimensions) {
      if (!d.name || !d.maxScore || d.maxScore <= 0) {
        return res.status(400).json({ error: `维度「${d.name || '未知'}」缺少满分值` });
      }
    }

    const id = uuidv4().slice(0, 8);
    const event = {
      id,
      name,
      contestants: contestants.map((c, i) => ({ id: `c${i + 1}`, name: c })),
      judges: judges.map((j, i) => ({ id: `j${i + 1}`, name: j })),
      dimensions: dimensions.map((d, i) => ({ id: `d${i + 1}`, name: d.name, maxScore: Number(d.maxScore) })),
      adminPassword: adminPassword || '',
      createdAt: new Date().toISOString(),
    };

    const events = readEvents();
    events[id] = event;
    writeEvents(events);

    const scores = readScores();
    scores[id] = {};
    writeScores(scores);

    res.json(event);
  } catch (err) {
    console.error('创建活动失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * GET /api/events — 获取所有活动列表（用于跨浏览器找到当前活动）
 */
app.get('/api/events', (req, res) => {
  try {
    const events = readEvents();
    const list = Object.values(events).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ events: list });
  } catch (err) {
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * GET /api/events/:id/public — 评委端获取活动信息（不需要 token）
 */
app.get('/api/events/:id/public', (req, res) => {
  try {
    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    res.json({
      event: {
        id: event.id,
        name: event.name,
        contestants: event.contestants,
        judges: event.judges.map(j => ({ id: j.id, name: j.name })),
        dimensions: event.dimensions,
      }
    });
  } catch (err) {
    console.error('获取活动失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * GET /api/events/:id/judge-status?judgeName=xxx — 获取某评委的提交状态和已有评分
 */
app.get('/api/events/:id/judge-status', (req, res) => {
  try {
    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    const { judgeName } = req.query;
    // 允许重复打分，始终返回未提交状态
    return res.json({ judge: null, myScores: null, submitted: false });
  } catch (err) {
    console.error('获取评委状态失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * POST /api/events/:id/scores — 评委提交评分（无需预设评委）
 * Body: { judgeName, scores: { "c1": { "d1": 25, "d2": 18 }, ... } }
 */
app.post('/api/events/:id/scores', (req, res) => {
  try {
    const { judgeName, judgeUnit, scores: judgeScores } = req.body;

    if (!judgeName || !judgeUnit || !judgeScores) {
      return res.status(400).json({ error: '缺少参数（姓名、单位、评分）' });
    }

    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    // 动态评委：每次提交都新建评委记录，同单位自动编号
    // 后台显示"单位名1""单位名2"...但评委手机上不显示编号
    const clientIp = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';

    const sameUnitJudges = event.judges.filter(j => j.unit === judgeUnit);
    const nextNum = sameUnitJudges.length + 1;
    const judgeId = `j${event.judges.length + 1}`;

    // 始终带编号：第一个"XX1", 第二个"XX2"...
    const backendName = `${judgeUnit}${nextNum}`;
    const judge = { id: judgeId, name: backendName, unit: judgeUnit };

    // 给之前未编号的同单位评委补编号
    sameUnitJudges.forEach((j, i) => {
      if (j.name === j.unit) j.name = j.unit + (i + 1);
    });

    event.judges.push(judge);
    writeEvents(events);

    // 允许覆盖已有评分（评委可以修改）
    const allScores = readScores();
    const eventScores = allScores[req.params.id] || {};

    // 验证评分完整性：每位选手每个维度都要有分，且不超过该维度满分
    for (const c of event.contestants) {
      const cs = judgeScores[c.id];
      if (!cs) return res.status(400).json({ error: `缺少项目「${c.name}」的评分` });
      for (const d of event.dimensions) {
        const val = cs[d.id];
        if (val === undefined || val === null || val === '') {
          return res.status(400).json({ error: `项目「${c.name}」的「${d.name}」维度未评分` });
        }
        if (Number(val) < 0 || Number(val) > d.maxScore) {
          return res.status(400).json({ error: `「${d.name}」评分范围应为 0-${d.maxScore}` });
        }
      }
    }

    // 保存评分
    const normalized = {};
    for (const c of event.contestants) {
      normalized[c.id] = {};
      for (const d of event.dimensions) {
        normalized[c.id][d.id] = Number(judgeScores[c.id][d.id]);
      }
    }

    if (!allScores[req.params.id]) allScores[req.params.id] = {};
    allScores[req.params.id][judge.id] = normalized;
    allScores[req.params.id][judge.id]._submittedAt = new Date().toISOString();
    allScores[req.params.id][judge.id]._ip = clientIp;
    writeScores(allScores);

    res.json({ success: true, message: '评分提交成功！' });
  } catch (err) {
    console.error('提交评分失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * GET /api/events/:id/results — 获取统分结果 + 评分明细（需要 adminPassword）
 */
app.get('/api/events/:id/results', (req, res) => {
  try {
    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    const allScores = readScores();
    const eventScores = allScores[req.params.id] || {};

    // 计算每位项目的统计（支持权重）
    const results = event.contestants.map(contestant => {
      let weightedTotalSum = 0, totalWeight = 0;
      let unweightedTotalSum = 0, unweightedCount = 0;

      event.judges.forEach(judge => {
        const judgeData = eventScores[judge.id];
        if (judgeData && judgeData[contestant.id]) {
          let totalForJudge = 0;
          event.dimensions.forEach(dim => {
            totalForJudge += judgeData[contestant.id][dim.id] || 0;
          });
          const w = judge.weight || 1;
          weightedTotalSum += totalForJudge * w;
          totalWeight += w;
          unweightedTotalSum += totalForJudge;
          unweightedCount++;
        }
      });

      // 各维度加权平均分
      const dimensionAvgs = {};
      event.dimensions.forEach(dim => {
        let weightedSum = 0, dimTotalWeight = 0;
        event.judges.forEach(judge => {
          const judgeData = eventScores[judge.id];
          if (judgeData && judgeData[contestant.id] && judgeData[contestant.id][dim.id] !== undefined) {
            const w = judge.weight || 1;
            weightedSum += judgeData[contestant.id][dim.id] * w;
            dimTotalWeight += w;
          }
        });
        dimensionAvgs[dim.name] = {
          avg: dimTotalWeight > 0 ? (weightedSum / dimTotalWeight).toFixed(2) : '-',
          maxScore: dim.maxScore,
        };
      });

      return {
        id: contestant.id,
        name: contestant.name,
        totalScore: unweightedCount > 0 ? unweightedTotalSum : 0,
        weightedTotalScore: totalWeight > 0 ? (weightedTotalSum / totalWeight) : 0,
        averageScore: unweightedCount > 0 ? (unweightedTotalSum / unweightedCount).toFixed(2) : '-',
        weightedAverageScore: totalWeight > 0 ? (weightedTotalSum / totalWeight).toFixed(2) : '-',
        dimensionAvgs,
        judgeCount: unweightedCount,
        totalWeight,
        totalJudges: event.judges.length,
      };
    });

    // 按加权总分排名
    results.sort((a, b) => b.weightedTotalScore - a.weightedTotalScore);
    results.forEach((r, i) => { r.rank = i + 1; });

    // 评委提交状态（含 IP 去重统计 + 单位 + 权重）
    const uniqueIps = new Set();
    const judgesStatus = event.judges.map(judge => ({
      id: judge.id,
      name: judge.name,
      unit: judge.unit || '',
      weight: judge.weight || 1,
      submitted: !!eventScores[judge.id],
      submittedAt: eventScores[judge.id]?._submittedAt || null,
      ip: eventScores[judge.id]?._ip || null,
    }));
    judgesStatus.forEach(j => { if (j.ip) uniqueIps.add(j.ip); });

    // 评分明细：每个项目 → 每个评委 → 每个维度
    const detailMatrix = event.contestants.map(c => {
      const judgeDetails = event.judges.map(j => {
        const jd = eventScores[j.id];
        if (!jd || !jd[c.id]) return null;
        const dims = {};
        let subtotal = 0;
        event.dimensions.forEach(d => {
          dims[d.name] = jd[c.id][d.id];
          subtotal += jd[c.id][d.id];
        });
        return { judgeName: j.name, judgeUnit: j.unit || '', judgeId: j.id, weight: j.weight || 1, dimensions: dims, subtotal };
      });
      return {
        contestantId: c.id,
        contestantName: c.name,
        judges: judgeDetails,
      };
    });

    res.json({
      event: { id: event.id, name: event.name, dimensions: event.dimensions },
      results,
      judgesStatus,
      detailMatrix,
      totalJudges: event.judges.length,
      submittedCount: judgesStatus.filter(j => j.submitted).length,
      uniqueIpCount: uniqueIps.size,
    });
  } catch (err) {
    console.error('获取结果失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * GET /api/events/:id/export — 导出 CSV（含明细）
 */
app.get('/api/events/:id/export', (req, res) => {
  try {
    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    const allScores = readScores();
    const eventScores = allScores[req.params.id] || {};

    const dimNames = event.dimensions.map(d => d.name);
    let csv = '﻿'; // BOM for Excel

    // 按项目汇总表
    csv += '=== 汇总排名 ===\n';
    csv += '排名,项目,' + dimNames.map(d => d + '(满分' + event.dimensions.find(x => x.name === d).maxScore + ')').join(',') + ',总分,平均分\n';

    const ranked = event.contestants.map(c => {
      let total = 0, count = 0;
      const dimSums = {};
      dimNames.forEach(dn => { dimSums[dn] = { sum: 0, cnt: 0 }; });
      event.judges.forEach(j => {
        const jd = eventScores[j.id];
        if (jd && jd[c.id]) {
          count++;
          event.dimensions.forEach(d => {
            dimSums[d.name].sum += jd[c.id][d.id] || 0;
            dimSums[d.name].cnt++;
            total += jd[c.id][d.id] || 0;
          });
        }
      });
      const avgs = {};
      dimNames.forEach(dn => { avgs[dn] = dimSums[dn].cnt > 0 ? (dimSums[dn].sum / dimSums[dn].cnt).toFixed(2) : '-'; });
      return { name: c.name, avgs, total, avg: count > 0 ? (total / count).toFixed(2) : '-' };
    });

    ranked.sort((a, b) => b.total - a.total);
    ranked.forEach((r, i) => {
      csv += `${i + 1},${r.name},${dimNames.map(dn => r.avgs[dn]).join(',')},${r.total.toFixed(2)},${r.avg}\n`;
    });

    // 明细表
    csv += '\n=== 评分明细 ===\n';
    csv += '项目,评委,' + dimNames.join(',') + ',小计\n';

    event.contestants.forEach(c => {
      event.judges.forEach(j => {
        const jd = eventScores[j.id];
        if (jd && jd[c.id]) {
          const vals = dimNames.map(dn => {
            const dim = event.dimensions.find(d => d.name === dn);
            return jd[c.id][dim.id];
          });
          const subtotal = vals.reduce((a, b) => a + b, 0);
          csv += `${c.name},${j.name},${vals.join(',')},${subtotal}\n`;
        } else {
          csv += `${c.name},${j.name},${dimNames.map(() => '-').join(',')},未提交\n`;
        }
      });
    });

    const safeName = encodeURIComponent(event.name);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${safeName}_评分结果.csv`);
    res.send(csv);
  } catch (err) {
    console.error('导出失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * DELETE /api/events/:id — 删除活动
 */
app.delete('/api/events/:id', (req, res) => {
  try {
    const events = readEvents();
    if (!events[req.params.id]) return res.status(404).json({ error: '活动不存在' });
    delete events[req.params.id];
    writeEvents(events);
    const scores = readScores();
    delete scores[req.params.id];
    writeScores(scores);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * POST /api/events/:id/reset-judge — 重置评委评分
 */
app.post('/api/events/:id/reset-judge', (req, res) => {
  try {
    const { judgeId } = req.body;
    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    const judge = event.judges.find(j => j.name === judgeId || j.id === judgeId);
    if (!judge) return res.status(403).json({ error: '无效的评委' });

    // 删除评分记录
    const scores = readScores();
    if (scores[req.params.id]) {
      delete scores[req.params.id][judge.id];
      writeScores(scores);
    }

    // 从评委列表中完全移除
    event.judges = event.judges.filter(j => j.id !== judge.id);
    writeEvents(events);

    res.json({ success: true, message: '评委及评分已彻底删除' });
  } catch (err) {
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * POST /api/events/:id/weights — 设置评委权重
 * Body: { weights: { "j1": 2.0, "j2": 0.5, ... } }
 */
app.post('/api/events/:id/weights', (req, res) => {
  try {
    const { weights } = req.body;
    if (!weights) return res.status(400).json({ error: '缺少权重数据' });

    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    event.judges.forEach(j => {
      if (weights[j.id] !== undefined) {
        j.weight = Number(weights[j.id]);
      }
    });
    writeEvents(events);
    res.json({ success: true, message: '权重已更新' });
  } catch (err) {
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * POST /api/events/:id/edit — 编辑活动的项目列表和评分维度
 */
app.post('/api/events/:id/edit', (req, res) => {
  try {
    const { contestants, dimensions, name } = req.body;
    const events = readEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: '活动不存在' });

    if (name) event.name = name;
    if (contestants) event.contestants = contestants.map((c, i) => ({ id: `c${i + 1}`, name: c }));
    if (dimensions) event.dimensions = dimensions.map((d, i) => ({ id: `d${i + 1}`, name: d.name, maxScore: Number(d.maxScore) }));
    writeEvents(events);

    res.json({ success: true, message: '活动已更新' });
  } catch (err) {
    console.error('编辑活动失败:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

/**
 * GET /api/qrcode?url=xxx — 生成二维码 SVG
 */
app.get('/api/qrcode', async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).json({ error: '缺少 url 参数' });
    const svg = await QRCode.toString(url, { type: 'svg', margin: 2, width: 256 });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch (err) {
    res.status(500).json({ error: '二维码生成失败' });
  }
});

// ============ 启动 ============
app.listen(PORT, () => {
  console.log(`\n  🏆 评分小程序已启动`);
  console.log(`  📱 本地访问: http://localhost:${PORT}`);
  console.log(`  📊 管理端:   http://localhost:${PORT}/#admin`);
  console.log(`\n  使用 bore 生成公网链接: bore local ${PORT} --to bore.pub\n`);
});
