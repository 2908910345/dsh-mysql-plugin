/**
 * Browser half of dsh-mysql-plugin.
 *
 * Two faces, both talking to the Host half over exact JSON routes:
 * - a database picker beside the composer (and on the new-session row);
 * - a settings page ("数据库连接") in the Settings panel, where the connection
 *   is configured. The same form is reachable from the picker, so the first
 *   run does not require leaving the conversation.
 *
 * When the routes are absent — plugin disabled, or a deployment without the
 * web server — the picker hides itself instead of rendering a dead control.
 */
window.__ModuleLoader__.load({
  id: 'dsh-mysql-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATE_URL = '/api/dsh-mysql/state'
    const BIND_URL = '/api/dsh-mysql/bind'
    const CONFIG_URL = '/api/dsh-mysql/config'
    const TEST_URL = '/api/dsh-mysql/config/test'
    const EXPORT_FORMATS = ['csv', 'json', 'jsonl', 'xlsx']
    const INLINE_ROW_LIMIT = 5000
    const PREVIEW_ROW_LIMIT = 200
    const REQUEST_TIMEOUT_MS = 15000
    const SAVE_TIMEOUT_MS = 20000

    const STYLE = [
      '.mysql-db-root { position: relative; display: inline-flex; align-items: center; }',
      '.mysql-db-chip {',
      '  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;',
      '  background: transparent; color: var(--dsw-alias-label-secondary);',
      '  font: inherit; font-size: 12px; line-height: 1; cursor: pointer; max-width: 240px;',
      '  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;',
      '}',
      '.mysql-db-chip:hover { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }',
      '.mysql-db-chip.is-bound { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }',
      '.mysql-db-chip[disabled] { opacity: 0.6; cursor: progress; }',
      '.mysql-db-panel {',
      '  position: absolute; z-index: 40; min-width: 240px; max-width: 340px;',
      '  max-height: 360px; overflow: auto; padding: 6px;',
      '  background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary);',
      '  border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;',
      '  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);',
      '}',
      '.mysql-db-panel.is-up { bottom: calc(100% + 8px); left: 0; }',
      '.mysql-db-panel.is-down { top: calc(100% + 8px); right: 0; }',
      '.mysql-db-title { padding: 4px 8px 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; }',
      '.mysql-db-note { padding: 4px 8px 8px; color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 1.4; word-break: break-word; }',
      '.mysql-db-ok { color: var(--dsw-alias-state-success-primary); }',
      '.mysql-db-empty { padding: 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; }',
      '.mysql-db-option {',
      '  display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%;',
      '  padding: 7px 8px; border: 0; border-radius: 6px; background: transparent;',
      '  color: inherit; font: inherit; font-size: 13px; text-align: left; cursor: pointer;',
      '}',
      '.mysql-db-option:hover { background: var(--dsw-alias-bg-layer-2); }',
      '.mysql-db-option.is-active { color: var(--dsw-alias-brand-primary); font-weight: 600; }',
      '.mysql-db-option-meta { color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 400; }',
      '.mysql-db-off { color: var(--dsw-alias-state-error-primary); border-top: 1px solid var(--dsw-alias-border-l1); margin-top: 4px; padding-top: 8px; }',
      '.mysql-db-link {',
      '  width: 100%; margin-top: 4px; padding: 7px 8px; border: 0; border-top: 1px solid var(--dsw-alias-border-l1);',
      '  background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px;',
      '  text-align: left; cursor: pointer;',
      '}',
      '.mysql-db-link:hover { color: var(--dsw-alias-label-primary); }',
      '.mysql-form { display: flex; flex-direction: column; gap: 12px; }',
      '.mysql-form-row { display: flex; flex-direction: column; gap: 5px; }',
      '.mysql-form-label { color: var(--dsw-alias-label-primary); font-size: 13px; }',
      '.mysql-form-hint { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.4; }',
      '.mysql-form-input {',
      '  width: 100%; box-sizing: border-box; padding: 7px 9px; border-radius: 7px;',
      '  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base);',
      '  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px;',
      '}',
      '.mysql-form-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }',
      '.mysql-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }',
      '.mysql-form-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
      '.mysql-form-save {',
      '  padding: 7px 16px; border: 0; border-radius: 7px; cursor: pointer;',
      '  background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base);',
      '  font: inherit; font-size: 13px; font-weight: 600;',
      '}',
      '.mysql-form-save[disabled] { opacity: 0.55; cursor: progress; }',
      '.mysql-form-test {',
      '  padding: 7px 12px; border-radius: 7px; cursor: pointer; background: transparent;',
      '  border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary);',
      '  font: inherit; font-size: 13px;',
      '}',
      '.mysql-form-test[disabled] { opacity: 0.55; cursor: progress; }',
      '.mysql-form-status { font-size: 12px; line-height: 1.4; word-break: break-word; }',
      '.mysql-page { display: flex; flex-direction: column; gap: 18px; max-width: 560px; }',
      '.mysql-page-title { font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '.mysql-page-text { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.6; }',
      '.mysql-page-hint { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }',
    ].join('\n')

    function formatSize(bytes) {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
      if (value < 1024) return `${Math.trunc(value)} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let amount = value / 1024
      let unit = 0
      while (amount >= 1024 && unit < units.length - 1) {
        amount /= 1024
        unit += 1
      }
      return `${Math.round(amount * 10) / 10} ${units[unit]}`
    }

    function delay(ms) {
      return new Promise(resolve => window.setTimeout(resolve, ms))
    }

    async function readJson(url, options = {}) {
      const controller = new AbortController()
      const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      const external = options.signal
      const forwardAbort = () => controller.abort()
      if (external !== undefined && external !== null) {
        if (external.aborted) controller.abort()
        else external.addEventListener('abort', forwardAbort)
      }
      const bridge = window.__DSH_MYSQL_BRIDGE__
      const token = bridge !== null && typeof bridge === 'object' && typeof bridge.token === 'string' ? bridge.token : ''
      try {
        const response = await fetch(url, {
          ...options,
          signal: controller.signal,
          headers: {
            ...token === '' ? {} : { 'x-dsh-mysql-token': token },
            ...options.headers,
          },
        })
        if (!response.ok) {
          let detail = ''
          try {
            const body = await response.json()
            if (body !== null && typeof body === 'object' && typeof body.error === 'string') detail = body.error
          } catch {
            // the body was not JSON
          }
          const error = new Error(detail === '' ? `HTTP ${response.status}` : detail)
          error.status = response.status
          throw error
        }
        return response.json()
      } finally {
        window.clearTimeout(timer)
        if (external !== undefined && external !== null) external.removeEventListener('abort', forwardAbort)
      }
    }

    function Field(props) {
      return h('label', { className: 'mysql-form-row' }, [
        h('span', { key: 'label', className: 'mysql-form-label' }, props.label),
        h('input', {
          key: 'input',
          className: 'mysql-form-input',
          type: props.type === undefined ? 'text' : props.type,
          value: props.value,
          placeholder: props.placeholder,
          autoComplete: 'off',
          spellCheck: false,
          onChange: event => props.onChange(event.target.value),
        }),
        props.hint === undefined ? null : h('span', { key: 'hint', className: 'mysql-form-hint' }, props.hint),
      ])
    }

    function SelectField(props) {
      return h('label', { className: 'mysql-form-row' }, [
        h('span', { key: 'label', className: 'mysql-form-label' }, props.label),
        h('select', {
          key: 'select',
          className: 'mysql-form-input',
          value: props.value,
          onChange: event => props.onChange(event.target.value),
        }, props.options.map(option => h('option', { key: option, value: option }, option.toUpperCase()))),
        props.hint === undefined ? null : h('span', { key: 'hint', className: 'mysql-form-hint' }, props.hint),
      ])
    }

    function parseDatabases(text) {
      return [...new Set(
        String(text)
          .split(/[\s,，;；]+/)
          .map(entry => entry.trim())
          .filter(entry => entry !== ''),
      )]
    }

    function ConnectionForm(props) {
      const compact = props.compact === true
      const [loaded, setLoaded] = React.useState(false)
      const [host, setHost] = React.useState('127.0.0.1')
      const [port, setPort] = React.useState('3306')
      const [user, setUser] = React.useState('root')
      const [password, setPassword] = React.useState('')
      const [passwordMode, setPasswordMode] = React.useState('keep')
      const [hasPassword, setHasPassword] = React.useState(false)
      const [defaultDatabase, setDefaultDatabase] = React.useState('')
      const [databasesText, setDatabasesText] = React.useState('')
      const [exportFormat, setExportFormat] = React.useState('csv')
      const [maxRows, setMaxRows] = React.useState('0')
      const [queryTimeoutMs, setQueryTimeoutMs] = React.useState('15000')
      const [supported, setSupported] = React.useState(true)
      const [busy, setBusy] = React.useState(false)
      const [status, setStatus] = React.useState({ tone: 'idle', text: '' })

      const applyConfig = (data) => {
        setHost(typeof data.host === 'string' ? data.host : '127.0.0.1')
        setPort(String(data.port ?? 3306))
        setUser(typeof data.user === 'string' ? data.user : 'root')
        setHasPassword(data.hasPassword === true)
        setDefaultDatabase(typeof data.defaultDatabase === 'string' ? data.defaultDatabase : '')
        setDatabasesText(Array.isArray(data.databases) ? data.databases.join(', ') : '')
        setExportFormat(EXPORT_FORMATS.includes(data.exportFormat) ? data.exportFormat : 'csv')
        setMaxRows(String(data.maxRows ?? 0))
        setQueryTimeoutMs(String(data.queryTimeoutMs ?? 15000))
        setSupported(data.supported !== false)
        setLoaded(true)
      }

      const load = React.useCallback(async () => {
        try {
          applyConfig(await readJson(CONFIG_URL))
        } catch (error) {
          setStatus({ tone: 'error', text: error && error.status === 404 ? '插件未启用，或当前部署不提供配置接口。' : '读取现有配置失败。' })
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const test = async () => {
        setStatus({ tone: 'idle', text: '正在用当前表单的值测试连接…' })
        try {
          const data = await readJson(TEST_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              host,
              port: Number(port),
              user,
              passwordMode,
              password,
            }),
          })
          if (data.ok === true) {
            setStatus({
              tone: 'ok',
              text: `连接成功，可访问 ${data.databases} 个数据库${data.serverVersion ? `（${data.serverVersion}）` : ''}。`,
            })
          } else {
            setStatus({ tone: 'error', text: String(data.error || '连接失败') })
          }
        } catch (error) {
          setStatus({ tone: 'error', text: `连接失败：${error && error.message ? error.message : '请检查主机、端口与账号'}` })
        }
      }

      const waitForReload = React.useCallback(async (expected, expectPassword) => {
        const deadline = Date.now() + SAVE_TIMEOUT_MS
        while (Date.now() < deadline) {
          await delay(700)
          try {
            const data = await readJson(CONFIG_URL)
            if (data.supported === false) continue
            const matches = String(data.host) === expected.host
              && Number(data.port) === expected.port
              && String(data.user) === expected.user
              && String(data.defaultDatabase ?? '') === expected.defaultDatabase
              && Number(data.maxRows) === expected.maxRows
              && Number(data.queryTimeoutMs) === expected.queryTimeoutMs
              && String(data.exportFormat ?? 'csv') === expected.exportFormat
              && (expectPassword === null || data.hasPassword === expectPassword)
              && parseDatabases(Array.isArray(data.databases) ? data.databases.join(',') : '').join('|') === expected.databases.join('|')
            if (matches) return true
          } catch {
            // the plugin is restarting; keep polling
          }
        }
        return false
      }, [])

      const save = async () => {
        setBusy(true)
        setStatus({ tone: 'idle', text: '正在保存…' })
        const expected = {
          host: host.trim(),
          port: Number(port),
          user: user.trim(),
          defaultDatabase: defaultDatabase.trim(),
          databases: parseDatabases(databasesText),
          exportFormat,
          maxRows: Number(maxRows),
          queryTimeoutMs: Number(queryTimeoutMs),
        }
        const expectPassword = passwordMode === 'set' ? true : passwordMode === 'clear' ? false : null
        let failure = ''
        try {
          await readJson(CONFIG_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...expected,
              passwordMode,
              password,
            }),
          })
        } catch (error) {
          // A restart can drop the reply; polling below decides the outcome.
          // Only validation (400) and "no config editor" (503) are final.
          if (error && (error.status === 400 || error.status === 503)) {
            failure = error.message
          }
        }
        if (failure !== '') {
          setBusy(false)
          setStatus({ tone: 'error', text: `保存失败：${failure}` })
          return
        }
        const confirmed = await waitForReload(expected, expectPassword)
        setBusy(false)
        if (!confirmed) {
          setStatus({ tone: 'error', text: '保存请求已发出，但插件没有在 20 秒内重新加载；请刷新页面后再检查配置。' })
          return
        }
        setStatus({ tone: 'ok', text: '已保存。' })
        setPassword('')
        setPasswordMode('keep')
        if (expectPassword !== null) setHasPassword(expectPassword)
        window.dispatchEvent(new CustomEvent('dsh-mysql:config-saved'))
        if (typeof props.onSaved === 'function') props.onSaved()
        load()
      }

      const statusClass = status.tone === 'ok'
        ? 'mysql-form-status mysql-db-ok'
        : status.tone === 'error'
          ? 'mysql-form-status mysql-db-note'
          : 'mysql-form-status mysql-form-hint'

      const passwordHint = hasPassword && passwordMode === 'keep'
        ? '已保存密码；留空保持不变。'
        : '本地 MySQL 账号的密码。'

      return h('div', { className: 'mysql-form' }, [
        h('div', { className: compact ? 'mysql-form-row' : 'mysql-form-grid', key: 'host' }, [
          h(Field, { key: 'host', label: '主机', value: host, onChange: setHost }),
          h(Field, { key: 'port', label: '端口', value: port, onChange: setPort }),
        ]),
        h(Field, { key: 'user', label: '用户名', value: user, onChange: setUser }),
        h(Field, {
          key: 'password',
          label: '密码',
          type: 'password',
          value: password,
          hint: passwordHint,
          onChange: (value) => {
            setPassword(value)
            setPasswordMode(value === '' ? 'keep' : 'set')
          },
        }),
        h('div', { key: 'rows', className: compact ? 'mysql-form-row' : 'mysql-form-grid' }, [
          h(Field, {
            key: 'maxRows',
            label: '单次查询行数上限',
            value: maxRows,
            hint: `0 表示不限制；超过 ${INLINE_ROW_LIMIT} 行时完整结果会写成工作区文件，模型只看前 ${PREVIEW_ROW_LIMIT} 行。`,
            onChange: setMaxRows,
          }),
          h(Field, {
            key: 'timeout',
            label: '查询超时（毫秒）',
            value: queryTimeoutMs,
            onChange: setQueryTimeoutMs,
          }),
        ]),
        compact
          ? null
          : h(Field, {
            key: 'databases',
            label: '允许访问的库（可选）',
            value: databasesText,
            hint: '逗号或空格分隔；留空表示除系统库外都可选。',
            onChange: setDatabasesText,
          }),
        compact
          ? null
          : h(SelectField, {
            key: 'exportFormat',
            label: '导出格式',
            value: exportFormat,
            options: EXPORT_FORMATS,
            hint: '结果落文件时使用；查询时也可以用 exportFormat 参数临时覆盖。',
            onChange: setExportFormat,
          }),
        compact
          ? null
          : h(Field, {
            key: 'defaultDatabase',
            label: '默认数据库（可选）',
            value: defaultDatabase,
            hint: '留空时每个会话自己选库；填了就作为没手动选库时的默认值。',
            onChange: setDefaultDatabase,
          }),
        h('div', { key: 'actions', className: 'mysql-form-actions' }, [
          h('button', {
            key: 'save',
            type: 'button',
            className: 'mysql-form-save',
            disabled: busy || !loaded || !supported,
            onClick: save,
          }, busy ? '保存中…' : '保存'),
          h('button', {
            key: 'test',
            type: 'button',
            className: 'mysql-form-test',
            disabled: busy || !loaded,
            onClick: test,
          }, '测试连接'),
          hasPassword
            ? h('button', {
              key: 'clear',
              type: 'button',
              className: 'mysql-form-test',
              disabled: busy || !loaded,
              onClick: () => {
                setPassword('')
                setPasswordMode('clear')
                setHasPassword(false)
                setStatus({ tone: 'idle', text: '保存后清除密码。' })
              },
            }, '清除密码')
            : null,
        ]),
        supported
          ? null
          : h('div', { key: 'supported', className: 'mysql-form-status mysql-db-note' }, '当前部署不能写入插件配置：请在 cordis.patch.yml 里改这一行。'),
        status.text === ''
          ? null
          : h('div', { key: 'status', className: statusClass }, status.text),
      ])
    }

    function DatabasePicker(props) {
      const sessionId = props.sessionId
      const placement = props.placement === 'down' ? 'down' : 'up'
      const [phase, setPhase] = React.useState('loading')
      const [bound, setBound] = React.useState('')
      const [databases, setDatabases] = React.useState([])
      const [notice, setNotice] = React.useState('')
      const [open, setOpen] = React.useState(false)
      const [showConfig, setShowConfig] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const rootRef = React.useRef(null)

      const refresh = React.useCallback(async () => {
        if (sessionId === undefined || sessionId === null || sessionId === '') {
          setBound('')
          setDatabases([])
          setPhase('ready')
          setNotice('会话还没创建：发送第一条消息后再选数据库。')
          return
        }
        try {
          const data = await readJson(`${STATE_URL}?sessionId=${encodeURIComponent(sessionId)}`)
          setBound(typeof data.bound === 'string' ? data.bound : '')
          setDatabases(Array.isArray(data.databases) ? data.databases : [])
          setNotice(data.ok === false && typeof data.error === 'string' ? data.error : '')
          setPhase('ready')
        } catch (error) {
          setPhase(error && error.status === 404 ? 'missing' : 'failed')
        }
      }, [sessionId])

      React.useEffect(() => {
        refresh()
      }, [refresh])

      React.useEffect(() => {
        const onSaved = () => { refresh() }
        window.addEventListener('dsh-mysql:config-saved', onSaved)
        return () => window.removeEventListener('dsh-mysql:config-saved', onSaved)
      }, [refresh])

      React.useEffect(() => {
        if (open) refresh()
      }, [open, refresh])

      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const root = rootRef.current
          if (root !== null && !root.contains(event.target)) setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      const choose = async (database) => {
        if (busy || sessionId === undefined || sessionId === null || sessionId === '') return
        setBusy(true)
        setNotice('')
        try {
          const data = await readJson(BIND_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, database }),
          })
          if (data.ok === true) {
            setBound(typeof data.bound === 'string' ? data.bound : '')
            setOpen(false)
          } else {
            setNotice(typeof data.error === 'string' ? data.error : '绑定失败')
          }
        } catch (error) {
          setNotice(`绑定失败：${error && error.message ? error.message : '请稍后再试'}`)
        } finally {
          setBusy(false)
        }
      }

      if (phase === 'missing') return null

      const label = phase === 'loading'
        ? '🗄 读取数据库…'
        : bound === ''
          ? '🗄 选择数据库'
          : `🗄 ${bound}`

      const panel = open ? h('div', {
        className: `mysql-db-panel is-${placement}`,
        role: 'menu',
        'aria-label': '选择本会话的 MySQL 数据库',
      }, [
        showConfig
          ? h('div', { key: 'config', style: { padding: '4px 8px 8px' } }, [
            h('div', { key: 'title', className: 'mysql-db-title' }, 'MySQL 连接设置'),
            h(ConnectionForm, {
              key: 'form',
              compact: true,
              onSaved: () => { setShowConfig(false); refresh() },
            }),
            h('button', {
              key: 'back',
              type: 'button',
              className: 'mysql-db-link',
              onClick: () => setShowConfig(false),
            }, '← 返回数据库列表'),
          ])
          : [
            h('div', { className: 'mysql-db-title', key: 'title' }, '本会话的 MySQL 数据库（只读）'),
            notice === '' ? null : h('div', { className: 'mysql-db-note', key: 'notice' }, notice),
            phase === 'failed'
              ? h('div', { className: 'mysql-db-empty', key: 'retry' }, [
                h('span', { key: 'text' }, '读取失败。'),
                h('button', {
                  key: 'button',
                  type: 'button',
                  className: 'mysql-db-option',
                  onClick: () => { setPhase('loading'); refresh() },
                }, '重试'),
              ])
              : null,
            databases.length === 0 && phase === 'ready'
              ? h('div', { className: 'mysql-db-empty', key: 'empty' }, '没有可用的数据库：先在下面填好连接账号。')
              : null,
            ...databases.map(database => h('button', {
              key: `db-${database.name}`,
              type: 'button',
              className: `mysql-db-option${database.name === bound ? ' is-active' : ''}`,
              role: 'menuitemradio',
              'aria-checked': database.name === bound,
              onClick: () => choose(database.name),
            }, [
              h('span', { key: 'name' }, database.name),
              h('span', { key: 'meta', className: 'mysql-db-option-meta' },
                `${database.tables} 张表${typeof database.sizeBytes === 'number' ? ` · ${formatSize(database.sizeBytes)}` : ''}`),
            ])),
            bound === ''
              ? null
              : h('button', {
                key: 'unbind',
                type: 'button',
                role: 'menuitem',
                className: 'mysql-db-option mysql-db-off',
                onClick: () => choose(''),
              }, '解除本会话绑定'),
            h('button', {
              key: 'config',
              type: 'button',
              role: 'menuitem',
              className: 'mysql-db-link',
              onClick: () => setShowConfig(true),
            }, '⚙ 连接设置（主机 / 账号 / 密码）'),
          ],
      ]) : null

      return h('div', { className: 'mysql-db-root', ref: rootRef }, [
        h('button', {
          key: 'chip',
          type: 'button',
          className: `mysql-db-chip${bound === '' ? '' : ' is-bound'}`,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-label': '选择本会话要分析的 MySQL 数据库（只读）',
          title: '选择本会话要分析的 MySQL 数据库（只读）',
          disabled: busy || phase === 'loading',
          onClick: () => setOpen(value => !value),
        }, label),
        panel,
      ])
    }

    function SettingsPage() {
      return h('div', { className: 'mysql-page' }, [
        h('div', { key: 'title', className: 'mysql-page-title' }, 'MySQL 连接'),
        h('div', { key: 'text', className: 'mysql-page-text' }, '配置本机 MySQL 连接。插件只读：AI 只能 SELECT / SHOW / EXPLAIN，不会改数据。'),
        h(ConnectionForm, { key: 'form' }),
        h('div', { key: 'hint', className: 'mysql-page-hint' },
          '每个对话各自绑定一个数据库：在输入框左侧点「🗄 选择数据库」，或输入 /db <库名>。密码保存在本机 profile，不会写进对话。行数上限填 0 表示不限制；结果很大时会写成工作区里的 CSV / JSON / XLSX 文件。'),
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // One stylesheet for every picker and settings page; removed with the
        // plugin instead of being duplicated inside each component.
        const installStyle = () => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-mysql', '')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => style.remove()
        }
        try {
          ctx.effect(installStyle)
        } catch {
          installStyle()
        }

        const picker = placement => props => h(DatabasePicker, {
          sessionId: props.sessionId,
          placement,
        })

        // A slot that this runtime does not declare is simply never dispatched:
        // wrapping each inject keeps one missing seat from taking the picker
        // down with it (DSH 0.2.2 has no `settings.section`).
        const injectSlot = (name, register) => {
          try {
            ctx.slots.inject(name, register)
          } catch (error) {
            try {
              console.warn(`mysql-db: slot ${name} is unavailable on this runtime`, error)
            } catch {
              // console is best effort
            }
          }
        }

        injectSlot('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'mysql-db-picker',
          order: 20,
        }, picker('up')))

        injectSlot('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'mysql-db-picker',
          order: 20,
        }, picker('down')))

        // 0.2.3+: a page in Settings.
        injectSlot('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'mysql-db',
          order: 22,
          label: () => '数据库连接',
        }, SettingsPage))

        // 0.2.2 and 0.2.3: the same page on this bundle's row in Plugins.
        injectSlot('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-mysql-plugin',
          order: 22,
        }, SettingsPage))
      },
    }
  },
})
