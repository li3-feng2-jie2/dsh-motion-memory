// mm-compress client half — classic-script bundle（非 ESM）
// 运动记忆插件的「会话压缩」设置页（settings.section slot，order 310）。
// 本批只做页面 + 档案表格 + 配置读写：不接压缩后端、不调 compactRegion、不写 compaction/summary。
// 手写 div + flex（无组件库），配置经 fetch POST /mmcompress/<endpoint> 调本包 host 半。

window.__ModuleLoader__.load({
  id: 'mm-compress',
  factory: function (require) {
    var React = require('react')

    var CHANNEL = '/mmcompress'

    // ── 主题 token（只用 Theme.listTokens 确认存在的）──────────────
    var inputStyle = {
      padding: '4px 8px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 4,
      background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
      fontSize: 12, boxSizing: 'border-box', fontFamily: 'inherit',
    }
    var btnStyle = {
      padding: '4px 12px', borderRadius: 4, fontSize: 12, cursor: 'pointer',
      background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
      border: '1px solid var(--dsw-alias-border-l1)',
    }
    var smallBtn = Object.assign({}, btnStyle, { padding: '2px 8px', fontSize: 11 })
    var dangerBtn = Object.assign({}, smallBtn, { color: 'var(--dsw-alias-state-error-primary)' })
    var sectionStyle = { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, padding: '10px 12px', marginBottom: 12 }
    var sectionTitleStyle = { fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--dsw-alias-label-primary)' }
    var sectionHintStyle = { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6, marginBottom: 8, whiteSpace: 'pre-wrap' }
    var rowStyle = { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, fontSize: 12 }
    var labelStyle = { width: 150, flexShrink: 0, color: 'var(--dsw-alias-label-secondary)' }
    var hintText = { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 }
    var warnStyle = { fontSize: 11, color: 'var(--dsw-alias-state-warn-primary)', lineHeight: 1.6, marginTop: 4 }
    var msgStyle = { padding: '6px 2px', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap' }

    var BACKEND_OPTS = [['native', 'native（DSH 原生摘要）'], ['digest', 'digest（逐轮摘录）']]
    var AUTO_OPTS = [['0.8', '0.8（自动触发）'], ['off', 'off（不自动触发）']]
    var LIMIT_OPTS = [
      ['ask', 'ask（到上限给两条路选）'],
      ['to-trunc-dynamic', 'to-trunc-dynamic（动态裁剪）'],
      ['to-trunc', 'to-trunc（裁剪）'],
      ['stop', 'stop（停止）'],
    ]
    var TRI_OPTS = [['', '跟随默认'], ['true', '允许'], ['false', '禁止']]
    var MODE_OPTS = [['dynamic', 'dynamic（动态预算）'], ['trunc-dynamic', 'trunc-dynamic（截断+动态）'], ['trunc', 'trunc（纯截断，不降级）']]

    function optList(pairs) {
      return pairs.map(function (x) { return React.createElement('option', { key: x[0], value: x[0] }, x[1]) })
    }

    // 信封与 mm-profile / mm-settings 一致：{ type:'client-request', rpcId, method, payload }
    function callHost(endpoint, payload) {
      return fetch(CHANNEL + '/' + endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'mmc-' + Math.random().toString(36).slice(2, 12),
          method: endpoint,
          payload: payload || {},
        }),
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      }).then(function (full) {
        if (full && full.result && full.result.value !== undefined) return full.result.value
        if (full && full.result && full.result.ok === false) throw new Error('rpc error')
        return full
      })
    }

    // 可变参：Section(标题, 提示, ...控件) —— 每个 Section 底下的控件可能不止一个
    function Section(title, hint) {
      var kids = Array.prototype.slice.call(arguments, 2)
      return React.createElement('div', { style: sectionStyle },
        React.createElement('div', { style: sectionTitleStyle }, title),
        hint ? React.createElement('div', { style: sectionHintStyle }, hint) : null,
        kids,
      )
    }
    function SRow(label, child, hint) {
      return React.createElement('div', null,
        React.createElement('div', { style: rowStyle },
          React.createElement('span', { style: labelStyle }, label),
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 } }, child),
        ),
        hint ? React.createElement('div', { style: Object.assign({}, hintText, { marginLeft: 158, marginBottom: 6 }) }, hint) : null,
      )
    }
    function Check(props) {
      return React.createElement('input', Object.assign({ type: 'checkbox', style: { width: 16, height: 16 } }, props))
    }

    // ── 档案行参数摘要 ──────────────────────────────────────────
    // 摘要列只有 ~200px：用短标记（✓/✗）代替长句，完整语义放 title 提示
    function summaryOf(row) {
      var parts = []
      if (row.budget !== undefined && row.budget !== null) parts.push('预算 ' + String(row.budget))
      if (row.hintTokens !== undefined) parts.push('hint ' + String(row.hintTokens))
      if (row.backend) parts.push(row.backend)
      if (row.autoTrigger) parts.push('触发 ' + row.autoTrigger + '*')
      if (row.allowModelCompress !== undefined) parts.push('模型预选' + (row.allowModelCompress ? '✓' : '✗'))
      if (row.allowPrecis !== undefined) parts.push('精确' + (row.allowPrecis ? '✓' : '✗'))
      if (row.mode) parts.push(row.mode)
      if (row.onLimit) parts.push('降级 ' + row.onLimit)
      if (!parts.length) return row.id === 'default' ? '全部未匹配模型共用（无覆盖）' : '跟随默认'
      return parts.join(' · ')
    }
    function defaultRow() { return { id: 'default', type: '默认配置', models: [] } }
    function ensureDefault(rows) {
      var list = Array.isArray(rows) ? rows.slice() : []
      var di = -1
      for (var i = 0; i < list.length; i++) { if (list[i] && list[i].id === 'default') { di = i; break } }
      if (di < 0) list.unshift(defaultRow())
      else if (di > 0) list.unshift(list.splice(di, 1)[0])
      return list
    }
    function nextProfileId(rows) {
      var max = 0
      for (var i = 0; i < (rows || []).length; i++) {
        var id = String((rows[i] && rows[i].id) || '')
        if (id.indexOf('profile-') === 0) {
          var n = Number(id.slice(8))
          if (isFinite(n) && n > max) max = n
        }
      }
      return 'profile-' + (max + 1)
    }
    // 预算：整数 token 或 N% —— 不合法返 null（与 host 侧 normBudget 同一口径）
    function parseBudget(raw) {
      var s = String(raw === undefined || raw === null ? '' : raw).trim()
      if (!s) return null
      if (s.charAt(s.length - 1) === '%') {
        var n = Number(s.slice(0, -1))
        return (isFinite(n) && n > 0 && n <= 100) ? (n + '%') : null
      }
      var v = Number(s)
      return (isFinite(v) && v >= 0) ? Math.round(v) : null
    }
    function parseModels(text) {
      var out = []
      String(text || '').split(/[,\uFF0C\s]+/).forEach(function (s) {
        var t = s.trim()
        if (t && out.indexOf(t) < 0) out.push(t)
      })
      return out
    }

    function Page() {
      var cfgS = React.useState(null)
      var cfg = cfgS[0]
      var setCfg = cfgS[1]
      var profilesS = React.useState([])
      var profiles = profilesS[0]
      var setProfiles = profilesS[1]
      var prefsS = React.useState({})
      var prefs = prefsS[0]
      var setPrefs = prefsS[1]
      var winS = React.useState(128000)
      var modelWindow = winS[0]
      var setModelWindow = winS[1]
      var modelsS = React.useState({ providers: [] })
      var models = modelsS[0]
      var setModels = modelsS[1]
      var diagS = React.useState(null)
      var diag = diagS[0]
      var setDiag = diagS[1]
      var msgS = React.useState('')
      var msg = msgS[0]
      var setMsg = msgS[1]
      var savingS = React.useState(false)
      var saving = savingS[0]
      var setSaving = savingS[1]
      var budgetS = React.useState('15000')
      var budgetDraft = budgetS[0]
      var setBudgetDraft = budgetS[1]
      var expandedS = React.useState('')
      var expanded = expandedS[0]
      var setExpanded = expandedS[1]
      var confirmS = React.useState(null)
      var confirmState = confirmS[0]
      var setConfirmState = confirmS[1]
      var loadedRef = React.useRef(false)
      var expandedModelsRef = React.useRef(false)

      function stamp() { return new Date().toLocaleTimeString() }

      function applyResult(v, opts) {
        if (!v) return
        if (v.ok === false) { setMsg(v.text || '保存失败'); return }
        if (v.compress) {
          setCfg(v.compress)
          // 只有真的保存了预算才回灌草稿：否则改档案/开关会把用户正在编辑的预算顶掉
          if (!opts || opts.syncBudget) setBudgetDraft(String(v.compress.budget))
        }
        if (Array.isArray(v.profiles)) setProfiles(ensureDefault(v.profiles))
        if (v.confirmPrefs) setPrefs(v.confirmPrefs)
        if (v.modelWindow) setModelWindow(v.modelWindow)
        if (v.text) setMsg(v.text)
      }

      function load() {
        if (loadedRef.current) return
        loadedRef.current = true
        return callHost('config', {}).then(function (v) {
          if (!v || v.ok === false) { setMsg((v && v.text) || '读取配置失败'); return }
          setCfg(v.compress)
          setProfiles(ensureDefault(v.profiles))
          setPrefs(v.confirmPrefs || {})
          setModelWindow(v.modelWindow || 128000)
          setBudgetDraft(String((v.compress && v.compress.budget) !== undefined ? v.compress.budget : '15000'))
        }).catch(function (e) { setMsg('读取配置失败：' + String((e && e.message) || e)) })
      }
      React.useEffect(function () { load() }, [])
      React.useEffect(function () {
        callHost('models', {}).then(function (v) { if (v && v.providers) setModels(v) }).catch(function () {})
        callHost('diagnostics', {}).then(function (v) { if (v) setDiag(v) }).catch(function () {})
      }, [])

      function expandModels() {
        if (expandedModelsRef.current) return
        expandedModelsRef.current = true
        callHost('models', { expand: true }).then(function (v) { if (v && v.providers) setModels(v) }).catch(function () {})
      }

      // 三态确认：prefs[key] 为真 → 直接执行；否则弹浮层（确认 / 取消 / ☑ 不再询问）
      function askConfirm(key, text, fn) {
        if (prefs && prefs[key]) { fn(); return }
        setConfirmState({ key: key, text: text, fn: fn, noAsk: false })
      }
      function resolveConfirm(okFlag) {
        var d = confirmState
        setConfirmState(null)
        if (!d || !okFlag) return
        if (d.noAsk && d.key) {
          var patch = {}
          patch[d.key] = true
          callHost('config-set', { patch: { confirmPrefs: patch } }).then(function (v) {
            if (v && v.confirmPrefs) setPrefs(v.confirmPrefs)
          }).catch(function () {})
        }
        if (d.fn) d.fn()
      }

      function patchLocal(patch) {
        setCfg(function (prev) { return Object.assign({}, prev || {}, patch) })
      }
      function saveCompress(patch, doneMsg) {
        setSaving(true)
        return callHost('config-set', { patch: { compress: patch } }).then(function (v) {
          applyResult(v, { syncBudget: Object.prototype.hasOwnProperty.call(patch || {}, 'budget') })
          if (v && v.ok !== false) setMsg((doneMsg || '已保存') + '（' + stamp() + '）')
        }).catch(function (e) { setMsg('保存失败：' + String((e && e.message) || e)) }).finally(function () { setSaving(false) })
      }
      function saveProfiles(next, doneMsg) {
        setSaving(true)
        setProfiles(ensureDefault(next))
        return callHost('config-set', { patch: { profiles: next } }).then(function (v) {
          applyResult(v, { syncBudget: false })
          if (v && v.ok !== false) setMsg((doneMsg || '档案已保存') + '（' + stamp() + '）')
        }).catch(function (e) { setMsg('保存失败：' + String((e && e.message) || e)) }).finally(function () { setSaving(false) })
      }

      function commitBudget() {
        var v = parseBudget(budgetDraft)
        if (v === null) {
          setMsg('预算格式无效：请填整数（如 15000）或百分比（如 30%）')
          setBudgetDraft(String(cfg.budget))
          return
        }
        if (v === cfg.budget) { setBudgetDraft(String(v)); return }
        askConfirm('budget-change', '把预算从 ' + String(cfg.budget) + ' 改为 ' + String(v) + '？', function () {
          patchLocal({ budget: v })
          setBudgetDraft(String(v))
          saveCompress({ budget: v }, '预算已保存')
        })
      }

      function commitRowField(row, key, value) {
        var next = profiles.map(function (r) {
          if (!r || r.id !== row.id) return r
          var n = Object.assign({}, r)
          if (value === undefined) delete n[key]
          else n[key] = value
          return n
        })
        saveProfiles(next, '档案已保存')
      }
      function commitRowType(row, e) {
        var t = String(e.target.value || '').trim()
        if (!t || t === row.type) { e.target.value = row.type; return }
        commitRowField(row, 'type', t.slice(0, 40))
      }
      function commitRowModels(row, e) {
        var list = parseModels(e.target.value)
        if (row.id !== 'default' && !list.length) {
          setMsg('档案「' + row.type + '」至少需要一个模型匹配串（如 lmstudio/*）')
          e.target.value = (row.models || []).join(', ')
          return
        }
        var same = JSON.stringify(list) === JSON.stringify(row.models || [])
        if (same) return
        commitRowField(row, 'models', row.id === 'default' ? [] : list)
      }
      function addRow() {
        var id = nextProfileId(profiles)
        var next = profiles.concat([{ id: id, type: '新类型', models: [] }])
        setExpanded(id)
        saveProfiles(next, '已新增档案行')
        setMsg('已新增 ' + id + '，请填入模型匹配串后生效（空模型行的保存会被丢弃）')
      }
      function deleteRow(row) {
        askConfirm('profile-delete', '删除档案「' + (row.type || row.id) + '」（' + row.id + '）？删除后需重新添加。', function () {
          var next = profiles.filter(function (r) { return r && r.id !== row.id })
          saveProfiles(next, '已删除档案')
        })
      }
      function appendModel(row, model) {
        var list = (row.models || []).slice()
        if (list.indexOf(model) >= 0) return
        list.push(model)
        commitRowField(row, 'models', list)
      }

      if (!cfg) {
        return React.createElement('div', { style: { padding: 16, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, msg || '加载中…')
      }

      var c = cfg
      var cap = Math.min(300000, Math.floor(0.3 * (Number(modelWindow) || 128000)))
      var start = Math.min(15000, cap)
      var parsedBudget = parseBudget(budgetDraft)
      var budgetTokens = parsedBudget === null ? null : (typeof parsedBudget === 'number' ? parsedBudget : Math.floor((Number(modelWindow) || 128000) * Number(String(parsedBudget).slice(0, -1)) / 100))
      var budgetWarn = (budgetTokens !== null && budgetTokens > cap)
        ? '预算 ' + String(budgetTokens) + ' tokens 超出推荐上限 ' + String(cap) + ' tokens（窗口 ' + String(modelWindow) + ' 的 30%）——仅提醒，不会改动你填的值。'
        : ''

      var candidateModels = []
      ;(models.providers || []).forEach(function (p) {
        (p.models || []).forEach(function (m) { candidateModels.push(String(p.provider) + '/' + String(m)) })
      })

      function paramForm(row) {
        var fields = []
        fields.push(React.createElement('label', { key: 'budget', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '预算'),
          React.createElement('input', {
            style: Object.assign({}, inputStyle, { width: 100 }), placeholder: '跟随默认（15000 或 30%）', defaultValue: row.budget === undefined ? '' : String(row.budget),
            onBlur: function (e) {
              var raw = String(e.target.value || '').trim()
              if (!raw) { commitRowField(row, 'budget', undefined); return }
              var v = parseBudget(raw)
              if (v === null) { setMsg('档案预算格式无效：请填 15000 或 30%'); e.target.value = row.budget === undefined ? '' : String(row.budget); return }
              commitRowField(row, 'budget', v)
            },
          }),
        ))
        fields.push(React.createElement('label', { key: 'hintTokens', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, 'hintTokens'),
          React.createElement('input', {
            type: 'number', style: Object.assign({}, inputStyle, { width: 90 }), placeholder: '1200', defaultValue: row.hintTokens === undefined ? '' : String(row.hintTokens),
            onBlur: function (e) {
              var raw = String(e.target.value || '').trim()
              if (!raw) { commitRowField(row, 'hintTokens', undefined); return }
              var n = Number(raw)
              if (!isFinite(n) || n < 0) { setMsg('hintTokens 需为非负整数'); e.target.value = row.hintTokens === undefined ? '' : String(row.hintTokens); return }
              commitRowField(row, 'hintTokens', Math.round(n))
            },
          }),
        ))
        fields.push(React.createElement('label', { key: 'backend', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '后端'),
          React.createElement('select', {
            style: Object.assign({}, inputStyle, { width: 110 }), value: row.backend || '',
            onChange: function (e) { commitRowField(row, 'backend', e.target.value || undefined) },
          }, React.createElement('option', { value: '' }, '跟随默认'), optList(BACKEND_OPTS)),
        ))
        fields.push(React.createElement('label', { key: 'autoTrigger', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '触发*'),
          React.createElement('select', {
            style: Object.assign({}, inputStyle, { width: 110 }), value: row.autoTrigger || '',
            onChange: function (e) { commitRowField(row, 'autoTrigger', e.target.value || undefined) },
          }, React.createElement('option', { value: '' }, '跟随默认'), optList(AUTO_OPTS)),
        ))
        fields.push(React.createElement('label', { key: 'allowModelCompress', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 }, title: '开：压缩前先让模型对该批轮次做 fold / keep / precis 取舍，没列到的轮次仍按方案自动分配（不改压缩方案）；关：直接按方案分配，可用 /mmcompact model 临时开' },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '模型预选'),
          React.createElement('select', {
            style: Object.assign({}, inputStyle, { width: 100 }),
            value: row.allowModelCompress === undefined ? '' : (row.allowModelCompress ? 'true' : 'false'),
            onChange: function (e) {
              var v = e.target.value
              commitRowField(row, 'allowModelCompress', v === '' ? undefined : (v === 'true'))
            },
          }, optList(TRI_OPTS)),
        ))
        fields.push(React.createElement('label', { key: 'allowPrecis', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '精确引用'),
          React.createElement('select', {
            style: Object.assign({}, inputStyle, { width: 100 }),
            value: row.allowPrecis === undefined ? '' : (row.allowPrecis ? 'true' : 'false'),
            onChange: function (e) {
              var v = e.target.value
              commitRowField(row, 'allowPrecis', v === '' ? undefined : (v === 'true'))
            },
          }, optList(TRI_OPTS)),
        ))
        fields.push(React.createElement('label', { key: 'mode', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '方案'),
          React.createElement('select', {
            style: Object.assign({}, inputStyle, { width: 150 }), value: row.mode || '',
            onChange: function (e) { commitRowField(row, 'mode', e.target.value || undefined) },
          }, React.createElement('option', { value: '' }, '跟随默认'), optList(MODE_OPTS)),
        ))
        fields.push(React.createElement('label', { key: 'onLimit', style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '超限降级'),
          React.createElement('select', {
            style: Object.assign({}, inputStyle, { width: 150 }), value: row.onLimit || '',
            onChange: function (e) { commitRowField(row, 'onLimit', e.target.value || undefined) },
          }, React.createElement('option', { value: '' }, '跟随默认'), optList(LIMIT_OPTS)),
        ))
        return React.createElement('div', {
          style: { display: 'flex', flexWrap: 'wrap', gap: 10, padding: '8px 10px', margin: '0 0 8px', borderRadius: 4, background: 'var(--dsw-alias-bg-layer-1)' },
        }, fields)
      }

      function rowBlock(row) {
        var isDefault = row.id === 'default'
        var open = expanded === row.id
        var kids = []
        kids.push(React.createElement('div', {
          key: 'main',
          style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 6px', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 12 },
        },
          React.createElement('div', { style: { width: 150, flexShrink: 0 } },
            isDefault
              ? React.createElement('span', { style: { fontSize: 12, fontWeight: 600 } }, '默认配置')
              : React.createElement('input', {
                style: Object.assign({}, inputStyle, { width: '100%' }), defaultValue: row.type || '',
                onBlur: function (e) { commitRowType(row, e) },
              }),
          ),
          React.createElement('div', { style: { flex: 1, minWidth: 0, display: 'flex', gap: 6, alignItems: 'center' } },
            isDefault
              ? React.createElement('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '（全部未匹配的模型）')
              : React.createElement('input', {
                style: Object.assign({}, inputStyle, { flex: 1, minWidth: 0 }),
                placeholder: '必填：型号或通配，如 lmstudio/*、*/qwen3-32b（多个用逗号分隔）',
                defaultValue: (row.models || []).join(', '),
                onFocus: expandModels,
                onBlur: function (e) { commitRowModels(row, e) },
              }),
            isDefault ? null : React.createElement('select', {
              style: Object.assign({}, inputStyle, { width: 116, flexShrink: 0 }), value: '',
              title: '从当前已配置的模型中插入候选（也可手填通配）',
              onFocus: expandModels,
              onChange: function (e) {
                if (!e.target.value) return
                appendModel(row, e.target.value)
                e.target.value = ''
              },
            },
              React.createElement('option', { value: '' }, '＋ 候选'),
              candidateModels.length
                ? candidateModels.map(function (m) { return React.createElement('option', { key: m, value: m }, m) })
                : React.createElement('option', { value: '', disabled: true }, '（暂无候选）'),
            ),
          ),
          React.createElement('button', {
            style: Object.assign({}, smallBtn, { width: 200, minWidth: 120, flexShrink: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
            title: summaryOf(row),
            onClick: function () { setExpanded(open ? '' : row.id) },
          }, (open ? '▾ ' : '▸ ') + summaryOf(row)),
          React.createElement('button', {
            style: Object.assign({}, dangerBtn, { width: 28, flexShrink: 0, opacity: isDefault ? 0.4 : 1, cursor: isDefault ? 'not-allowed' : 'pointer' }),
            disabled: isDefault || saving,
            title: isDefault ? '默认配置不可删除' : '删除该档案',
            onClick: function () { if (!isDefault) deleteRow(row) },
          }, '✕'),
        ))
        if (open) kids.push(React.createElement('div', { key: 'form' }, paramForm(row)))
        return React.createElement('div', { key: row.id }, kids)
      }

      return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
        React.createElement('div', { style: { padding: '8px 12px', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', borderBottom: '1px dashed var(--dsw-alias-border-l1)', lineHeight: 1.7 } },
          '【运动记忆插件 · 会话压缩】本插件用自己的逐轮摘录替代 DSH 原生摘要（真写入需「启用 + 后端 digest」）。本页改动直接落盘到 motion-memory 配置文件并即时生效。入口：会话输入框 /mmcompact（留空＝直接压缩，plan＝只预演，status＝看生效配置）或模型工具 memory_compress_commit。'),
        React.createElement('div', { style: { flex: 1, overflowY: 'auto', padding: 12 } },
          Section('① 主开关与后端', '总开关与压缩后端类型。关闭只影响压缩，不影响记忆功能。会话输入框里的 /mmcompact 留空即直接压缩 / plan 只预演 / status 看配置，不改这里的任何设置。',
            SRow('启用会话压缩', Check({
              checked: !!c.enabled, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ enabled: v })
                saveCompress({ enabled: v }, v ? '已启用会话压缩' : '已停用会话压缩')
              },
            })),
            SRow('压缩后端', React.createElement('select', {
              style: Object.assign({}, inputStyle, { width: 200 }), value: c.backend || 'native', disabled: saving,
              onChange: function (e) {
                var v = e.target.value
                if (v === c.backend) return
                askConfirm('backend-switch', '切换压缩后端：' + String(c.backend) + ' → ' + v + '？', function () {
                  patchLocal({ backend: v })
                  saveCompress({ backend: v }, '压缩后端已保存')
                })
              },
            }, optList(BACKEND_OPTS)), 'native 走 DSH 原生摘要压缩；digest 由本插件接管，逐轮摘录（用户话 + 末步）。'),
          ),
          Section('② 触发', '自动触发阈值、手动命令、压缩前的模型预选。带 * 的「自动触发」属批次 5，当前只存不生效。',
            SRow('自动触发 *', React.createElement('select', {
              style: Object.assign({}, inputStyle, { width: 200 }), value: c.autoTrigger || '0.8', disabled: saving,
              onChange: function (e) {
                var v = e.target.value
                patchLocal({ autoTrigger: v })
                saveCompress({ autoTrigger: v }, '触发阈值已保存（批次 5 未接，暂不生效）')
              },
            }, optList(AUTO_OPTS)), '⚠ 只存配置，当前不会自动触发：自动压缩路径仍由 DSH 原生按 80% 生效；本插件的压缩由 /mmcompact 或模型工具手动发起。'),
            SRow('手动命令', Check({
              checked: c.manualCommand !== false, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ manualCommand: v })
                saveCompress({ manualCommand: v }, v ? '已允许手动触发' : '已禁用手动触发')
              },
            }), '只拦命令入口：关闭后 /mmcompact（含 plan 预演与带预算的执行）会被拒，/mmcompact status 始终可看配置；模型工具 memory_compress_commit 不受影响（那是模型自己判断何时压）。'),
            SRow('模型预选', Check({
              checked: !!c.allowModelCompress, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ allowModelCompress: v })
                saveCompress({ allowModelCompress: v }, v ? '已开启模型预选：压缩前先让模型重排轮次' : '已关闭模型预选')
              },
            }), '开启后，每次执行压缩前先让模型对较早的轮次做一次取舍（fold 折成一行 / keep 保全文 / precis 重述），没被列到的轮次仍按所选方案自动分配。代价是每次多一次模型调用；也可以用 /mmcompact model 只对这一次开启。'),
          ),
          Section('③ 预算', '预算可填整数 token（15000）或百分比（30%）。推荐值只做提示，填超不会改动你填的值。',
            SRow('压缩预算', React.createElement('input', {
              style: Object.assign({}, inputStyle, { width: 140 }), value: budgetDraft, disabled: saving,
              placeholder: '15000 或 30%',
              onChange: function (e) { setBudgetDraft(e.target.value) },
              onBlur: commitBudget,
            }), '当前模型窗口 ' + String(modelWindow) + ' tokens → 推荐上限 ' + String(cap) + ' / 推荐起步 ' + String(start) + '（cap = min(300000, 0.3×W)，start = min(15000, cap)）'),
            budgetWarn ? React.createElement('div', { style: warnStyle }, '⚠ ' + budgetWarn) : null,
            SRow('分配方案 mode', React.createElement('select', {
              style: Object.assign({}, inputStyle, { width: 200 }), value: c.mode || 'dynamic', disabled: saving,
              onChange: function (e) {
                var v = e.target.value
                if (v === c.mode) return
                patchLocal({ mode: v })
                saveCompress({ mode: v }, '分配方案已保存：' + v)
              },
            }, optList([['dynamic', 'dynamic（动态预算，四档阶梯）'], ['trunc-dynamic', 'trunc-dynamic（截断 + 动态）'], ['trunc', 'trunc（纯截断，不降级）']])), 'dynamic 先用骨架保住每一轮，再把剩余预算从最新轮倒序升级；trunc 只从末尾装，装不下就丢。'),
          ),
          Section('④ 模型档案', '按模型匹配到不同压缩参数。首行「默认配置」不可删除，负责全部未匹配的模型；其余行可增可删。'
            + '每行从左到右：① 类型名（自己起的分类，仅显示用）② 模型匹配串（必填，逗号分隔，支持通配）③ ＋候选（从已配置模型里挑，也可手填）④ 参数摘要（点开调参）。'
            + '带 * 的「触发」属批次 5，当前只存不生效；「模型预选」已生效：压缩前先让模型对较早的轮次做一次取舍'
            + '（fold 折一行 / keep 保全文 / precis 重述），没被列到的轮次仍按方案自动分配，不改变所选方案。',
            React.createElement('div', null,
              React.createElement('div', { style: { display: 'flex', gap: 8, padding: '4px 6px', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
                React.createElement('div', { style: { width: 150, flexShrink: 0 } }, '类型 / 名称'),
                React.createElement('div', { style: { flex: 1, minWidth: 0 } }, '模型匹配串（必填，逗号分隔，支持通配）'),
                React.createElement('div', { style: { width: 200, flexShrink: 1, minWidth: 120 } }, '参数摘要'),
                React.createElement('div', { style: { width: 28, flexShrink: 0 } }, ''),
              ),
              profiles.map(rowBlock),
              React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-start', marginTop: 8 } },
                React.createElement('button', { style: smallBtn, disabled: saving, onClick: addRow }, '+ 新增类型'),
              ),
            ),
          ),
          Section('⑤ 提示', '轮次标记里显示 token 数的触发阈值（绝对值，不随预算漂移）。',
            SRow('hintTokens', React.createElement('input', {
              type: 'number', style: Object.assign({}, inputStyle, { width: 120 }), defaultValue: String(c.hintTokens === undefined ? 1200 : c.hintTokens), key: 'hint-' + String(c.hintTokens), disabled: saving,
              onBlur: function (e) {
                var n = Number(e.target.value)
                if (!isFinite(n) || n < 0) { setMsg('hintTokens 需为非负整数'); e.target.value = String(c.hintTokens); return }
                if (Math.round(n) === c.hintTokens) return
                saveCompress({ hintTokens: Math.round(n) }, '提示预算已保存')
              },
            }), '默认 1200：超过该值的轮次在标记里带具体 token 数，提示模型可以 precis 精简。'),
          ),
          Section('⑥ 轮次与子轮次', '只影响压缩产物的块头（■ 轮次 N），不参与压缩判断；每轮注入给模型的「轮次 N」是另一套（设置 → 运动记忆 → 提示词注入）。',
            SRow('显示轮次标记', Check({
              checked: c.turnMarks !== false, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ turnMarks: v })
                saveCompress({ turnMarks: v }, v ? '产物块头显示「■ 轮次 N」' : '产物块头只留编号「■ N」')
              },
            }), '勾选＝■ 轮次 12；不勾＝■ 12（省几个 token，坐标仍在 @12:step5 / 区间回读里）。'),
            SRow('标记带时间', Check({
              checked: !!c.turnMarksTime, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ turnMarksTime: v })
                saveCompress({ turnMarksTime: v }, v ? '产物块头已带时间' : '产物块头不再带时间')
              },
            }), '勾选后块头变成「■ 轮次 12 · 2026-11-24 20:35」；同一块/同一天只写 HH:MM，跨天写完整日期。'),
          ),
          Section('⑦ 降级', '预算/窗口超限时的处理方式。到上限的判据：全文轮数不够、产物超预算、或真的丢了轮次。',
            SRow('超限降级', React.createElement('select', {
              style: Object.assign({}, inputStyle, { width: 220 }), value: c.onLimit || 'ask', disabled: saving,
              onChange: function (e) {
                var v = e.target.value
                patchLocal({ onLimit: v })
                saveCompress({ onLimit: v }, '降级策略已保存')
              },
            }, optList(LIMIT_OPTS)), 'ask = 到上限不自动降级，在压缩结果里给出两条路（/mmcompact model 让模型重排轮次 / trunc 换截断方案）；其余为自动策略。'),
          ),
          Section('⑧ 子代理', '压缩产物里子代理是主线的一对事件：→ 发起 / ← 汇报，坐标形如 @12:step5（拷贝出来就是合法 openTurn）。这里只控制它花多少钱。',
            SRow('收录子代理', Check({
              checked: c.includeSubagents !== false, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ includeSubagents: v })
                saveCompress({ includeSubagents: v }, v ? '已收录子代理交互' : '已关闭子代理收录')
              },
            }), '关闭后产物里完全不提子代理（名录、发起/汇报行都不出现）——长线任务会丢掉「用过哪些子代理」的线索，不推荐。'),
            SRow('单条上限 subagentTokens', React.createElement('input', {
              type: 'number', style: Object.assign({}, inputStyle, { width: 120 }), defaultValue: String(c.subagentTokens === undefined ? 150 : c.subagentTokens), key: 'subtok-' + String(c.subagentTokens), disabled: saving,
              onBlur: function (e) {
                var n = Number(e.target.value)
                if (!isFinite(n) || n < 0) { setMsg('subagentTokens 需为非负整数'); e.target.value = String(c.subagentTokens); return }
                if (Math.round(n) === c.subagentTokens) return
                saveCompress({ subagentTokens: Math.round(n) }, '子代理单条上限已保存')
              },
            }), '每条 closing 截到这个长度。默认 150：实测 closing 平均 995 tok，截到 150 保留 15%。'),
            SRow('总量池 subPoolTokens', React.createElement('input', {
              type: 'number', style: Object.assign({}, inputStyle, { width: 120 }), defaultValue: String(c.subPoolTokens === undefined ? 1500 : c.subPoolTokens), key: 'subpool-' + String(c.subPoolTokens), disabled: saving,
              onBlur: function (e) {
                var n = Number(e.target.value)
                if (!isFinite(n) || n < 0) { setMsg('subPoolTokens 需为非负整数'); e.target.value = String(c.subPoolTokens); return }
                if (Math.round(n) === c.subPoolTokens) return
                saveCompress({ subPoolTokens: Math.round(n) }, '子代理详情池已保存')
              },
            }), '所有子代理详情共用的池子，越新越优先。装不进池的只留名录行（名录已有发起/汇报坐标），正文用 @sub:SN 回读。默认 1500。'),
            SRow('跳过「只回一句已完成」', Check({
              checked: c.subagentSkipDone === true, disabled: saving,
              onChange: function (e) {
                var v = !!e.target.checked
                patchLocal({ subagentSkipDone: v })
                saveCompress({ subagentSkipDone: v }, v ? '已开启短回复过滤' : '已关闭短回复过滤')
              },
            }), '仅过滤整段就是「完成/搞定/done」这类短回复的 closing（带去噪线）；长汇报一律保留。'),
          ),
          Section('⑨ 压缩引擎与最近记录（只读）', '「压缩引擎」是 compaction 服务的接管状态：desktop 的 preset 用隔离作用域放 compaction，插件靠 registry 跨作用域解析；显示「未找到」时压缩一定失败。「已接管」＝写入会走本插件的逐轮摘录。'
            + '下面是最近一次真写入的记录（落在「记忆根/.cache/压缩记录/YYYY/MM/」）；完整记录在记忆页「轮次总结」里按轮次调阅。',
            React.createElement('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
              [['压缩引擎', diag && diag.engine
                ? (diag.engine.ok
                  ? (diag.engine.patched ? '已接管' : '找到未接管')
                  : '未找到')
                : null],
               ['已压缩次数', diag ? diag.compactCount : null],
               ['上次产物 token', diag && diag.outputTokens ? (diag.rawTokens ? String(diag.outputTokens) + '（原 ' + String(diag.rawTokens) + '）' : String(diag.outputTokens)) : null],
               ['上次覆盖轮次', diag && diag.lastTurnSpan ? diag.lastTurnSpan : null],
               ['上次时间', diag && diag.lastAt ? String(diag.lastAt).slice(0, 16).replace('T', ' ') : null],
               ['上次模型预选', diag && diag.lastModelSelect
                 ? (diag.lastModelSelect.ok
                   ? (diag.lastModelSelect.stat
                     ? 'fold ' + (diag.lastModelSelect.stat.fold || 0) + '／keep ' + (diag.lastModelSelect.stat.keep || 0)
                       + '／precis ' + (diag.lastModelSelect.stat.precis || 0)
                     : '已跑')
                   : '未生效')
                 : null]].map(function (it) {
                return React.createElement('div', { key: it[0], style: { flex: 1, minWidth: 0, padding: '8px 10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 4 } },
                  React.createElement('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } }, it[0]),
                  React.createElement('div', { style: { fontSize: 16, fontWeight: 600 } }, it[1] === null || it[1] === undefined ? '—' : String(it[1])),
                )
              }),
            ),
          ),
          msg ? React.createElement('div', { style: msgStyle }, msg) : null,
        ),
        confirmState ? React.createElement('div', {
          style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10020 },
          onClick: function (e) { if (e.target === e.currentTarget) setConfirmState(null) },
        },
          React.createElement('div', { style: { width: 440, maxWidth: '90%', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, padding: 16 } },
            React.createElement('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, '请确认'),
            React.createElement('div', { style: { fontSize: 12, lineHeight: 1.7, whiteSpace: 'pre-wrap', marginBottom: 12 } }, confirmState.text),
            React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 12, cursor: 'pointer' } },
              React.createElement('input', {
                type: 'checkbox', checked: !!confirmState.noAsk, style: { width: 14, height: 14 },
                onChange: function (e) { setConfirmState(Object.assign({}, confirmState, { noAsk: !!e.target.checked })) },
              }), '☑ 不再询问（本机记住这次选择）'),
            React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
              React.createElement('button', { style: btnStyle, onClick: function () { resolveConfirm(false) } }, '取消'),
              React.createElement('button', { style: Object.assign({}, btnStyle, { background: 'var(--dsw-alias-state-error-primary)', color: '#fff', borderColor: 'transparent', fontWeight: 600 }), onClick: function () { resolveConfirm(true) } }, '确认'),
            ),
          ),
        ) : null,
      )
    }

    return {
      name: 'mm-compress',
      inject: ['slots'],
      apply: function (ctx) {
        var slots = ctx.get('slots')
        if (!slots) return
        // 设置页分区：「运动记忆」之后（mm-settings order 300）
        slots.inject('settings.section', function () {
          return slots.register(
            { name: 'settings.section', id: 'mm-compress', order: 310, label: '会话压缩' },
            function () { return React.createElement(Page) },
          )
        })
      },
    }
  },
})
