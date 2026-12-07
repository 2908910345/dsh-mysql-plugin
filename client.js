/**
 * Browser half of @local/dsh-mysql.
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
  id: '@local/dsh-mysql',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATE_URL = '/api/dsh-mysql/state'
    const BIND_URL = '/api/dsh-mysql/bind'
    const CONFIG_URL = '/api/dsh-mysql/config'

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
      '.mysql-form-actions { display: flex; align-items: center; gap: 10px; }',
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
      '.mysql-form-status { font-size: 12px; line-height: 1.4; word-break: break-word; }',
      '.mysql-page { display: flex; flex-direction: column; gap: 18px; max-width: 560px; }',
      '.mysql-page-title { font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '.mysql-page-text { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.6; }',
      '.mysql-page-hint { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }',
    ].join('\n')

    async function readJson(url, options) {
      const bridge = window.__DSH_MYSQL_BRIDGE__
      const token = bridge !== null && typeof bridge === 'object' && typeof bridge.token === 'string' ? bridge.token : ''
      const response = await fetch(url, {
        ...options,
        headers: {
          ...token === '' ? {} : { 'x-dsh-mysql-token': token },
          ...options?.headers,
        },
      })
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return response.json()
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
      const [maxRows, setMaxRows] = React.useState('200')
      const [queryTimeoutMs, setQueryTimeoutMs] = React.useState('15000')
      const [busy, setBusy] = React.useState(false)
      const [status, setStatus] = React.useState({ tone: 'idle', text: '' })

      const applyConfig = data => {
        setHost(typeof data.host === 'string' ? data.host : '127.0.0.1')
        setPort(String(data.port ?? 3306))
        setUser(typeof data.user === 'string' ? data.user : 'root')
        setHasPassword(data.hasPassword === true)
        setDefaultDatabase(typeof data.defaultDatabase === 'string' ? data.defaultDatabase : '')
        setMaxRows(String(data.maxRows ?? 200))
        setQueryTimeoutMs(String(data.queryTimeoutMs ?? 15000))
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
        setStatus({ tone: 'idle', text: '正在连接…' })
        try {
          const data = await readJson(`${STATE_URL}?sessionId=`)
          if (data.ok === true) {
            setStatus({ tone: 'ok', text: `连接成功，可访问 ${data.databases.length} 个数据库。` })
          } else {
            setStatus({ tone: 'error', text: String(data.error || '连接失败') })
          }
        } catch (error) {
          setStatus({ tone: 'error', text: '连接失败，请检查主机、端口与账号。' })
        }
      }

      const save = async () => {
        setBusy(true)
        setStatus({ tone: 'idle', text: '正在保存…' })
        try {
          await readJson(CONFIG_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              host,
              port: Number(port),
              user,
              passwordMode,
              password,
              defaultDatabase,
              maxRows: Number(maxRows),
              queryTimeoutMs: Number(queryTimeoutMs),
            }),
          })
          setBusy(false)
          setStatus({ tone: 'ok', text: '已保存，插件正在重新加载…' })
          setPassword('')
          setPasswordMode('keep')
          window.setTimeout(() => {
            load()
            window.dispatchEvent(new CustomEvent('dsh-mysql:config-saved'))
            if (typeof props.onSaved === 'function') props.onSaved()
          }, 2500)
        } catch (error) {
          setBusy(false)
          if (error && error.status === 400) {
            setStatus({ tone: 'error', text: '有字段不合法，请检查端口、行数与超时。' })
          } else {
            setStatus({ tone: 'error', text: '保存失败：当前部署不能写入插件配置。' })
          }
        }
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
            if (value !== '') setPasswordMode('set')
          },
        }),
        h('div', { key: 'rows', className: compact ? 'mysql-form-row' : 'mysql-form-grid' }, [
          h(Field, {
            key: 'maxRows',
            label: '单次查询行数上限',
            value: maxRows,
            hint: '0 表示不限制；超过 5000 行时完整结果会落成 CSV 文件。',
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
            disabled: busy || !loaded,
            onClick: save,
          }, busy ? '保存中…' : '保存'),
          h('button', {
            key: 'test',
            type: 'button',
            className: 'mysql-form-test',
            onClick: test,
          }, '测试连接'),
          hasPassword
            ? h('button', {
              key: 'clear',
              type: 'button',
              className: 'mysql-form-test',
              onClick: () => {
                setPassword('')
                setPasswordMode('clear')
                setHasPassword(false)
                setStatus({ tone: 'idle', text: '保存后清除密码。' })
              },
            }, '清除密码')
            : null,
        ]),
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
        if (sessionId === undefined || sessionId === null || sessionId === '') return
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
          setNotice('绑定失败，请稍后再试')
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
              h('span', { key: 'meta', className: 'mysql-db-option-meta' }, `${database.tables} 张表`),
            ])),
            bound === ''
              ? null
              : h('button', {
                key: 'unbind',
                type: 'button',
                className: 'mysql-db-option mysql-db-off',
                onClick: () => choose(''),
              }, '解除本会话绑定'),
            h('button', {
              key: 'config',
              type: 'button',
              className: 'mysql-db-link',
              onClick: () => setShowConfig(true),
            }, '⚙ 连接设置（主机 / 账号 / 密码）'),
          ],
      ]) : null

      return h('div', { className: 'mysql-db-root', ref: rootRef }, [
        h('style', { key: 'style' }, STYLE),
        h('button', {
          key: 'chip',
          type: 'button',
          className: `mysql-db-chip${bound === '' ? '' : ' is-bound'}`,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          title: '选择本会话要分析的 MySQL 数据库（只读）',
          disabled: busy || phase === 'loading',
          onClick: () => setOpen(value => !value),
        }, label),
        panel,
      ])
    }

    function SettingsPage() {
      return h('div', { className: 'mysql-page' }, [
        h('style', { key: 'style' }, STYLE),
        h('div', { key: 'title', className: 'mysql-page-title' }, 'MySQL 连接'),
        h('div', { key: 'text', className: 'mysql-page-text' }, '配置本机 MySQL 连接。插件只读：AI 只能 SELECT / SHOW / EXPLAIN，不会改数据。'),
        h(ConnectionForm, { key: 'form' }),
        h('div', { key: 'hint', className: 'mysql-page-hint' },
          '每个对话各自绑定一个数据库：在输入框左侧点「🗄 选择数据库」，或输入 /db <库名>。密码保存在本机 profile，不会写进对话。行数上限填 0 表示不限制；结果超过 5000 行时，完整数据会写成工作区里的 CSV 文件。'),
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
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
          key: '@local/dsh-mysql',
          order: 22,
        }, SettingsPage))
      },
    }
  },
})
