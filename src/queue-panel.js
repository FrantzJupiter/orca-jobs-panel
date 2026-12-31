const { plugin, locale } = window.orca
const pt = /^pt(?:-|$)/i.test(locale)
const t = (portuguese, english) => pt ? portuguese : english
const list = document.querySelector('#queue')
const pause = document.querySelector('#pause')
const message = document.querySelector('#message')
const hint = document.querySelector('#hint')
document.documentElement.lang = locale
document.querySelector('#heading').textContent = t('Fila', 'Queue')
pause.textContent = t('Pausar fila', 'Pause queue')
let dragged
let busy = false
let reading = 0
let focusAfter

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

const identity = (entry) => ({ pid: entry.pid, order: entry.order ?? entry.since })

function action(label, run, disabled = false, id = '') {
  const button = element('button', '', label)
  button.type = 'button'
  button.disabled = disabled
  button.id = id
  button.addEventListener('click', () => {
    focusAfter = id
    void run()
  })
  return button
}

function clearDrag() {
  dragged = undefined
  for (const row of list.children) {
    row.classList.remove('dragging')
    delete row.dataset.drop
  }
}

async function mutate(name, data, resultKey) {
  if (busy) return
  busy = true
  message.textContent = ''
  try {
    const result = await plugin.request(name, data)
    if (resultKey && !result[resultKey]) message.textContent = t('O item mudou. A fila foi atualizada.', 'The item changed. The queue was refreshed.')
  } catch {
    message.textContent = t('Não foi possível alterar a fila.', 'Could not update the queue.')
  } finally {
    busy = false
    await refresh()
  }
}

function render(queue) {
  const waiting = queue.entries.filter((entry) => entry.state === 'waiting')
  hint.textContent = waiting.length
    ? t('Arraste pelo puxador ou use Subir e Descer.', 'Drag by the handle or use Move up and Move down.')
    : queue.entries.length ? '' : t('A fila está vazia.', 'The queue is empty.')
  pause.disabled = false
  pause.textContent = queue.paused ? t('Retomar fila', 'Resume queue') : t('Pausar fila', 'Pause queue')
  pause.onclick = () => { focusAfter = 'pause'; void mutate('jobs.queue.pause', { paused: !queue.paused }) }

  list.replaceChildren(...queue.entries.map((entry) => {
    const row = element('li')
    const body = element('article')
    const item = element('div', 'item')
    const title = element('strong', 'title', entry.title)
    title.title = entry.command ?? entry.title
    const index = waiting.indexOf(entry)
    const state = index < 0 ? t('Rodando', 'Running') : t(`Na fila · ${index + 1}`, `Waiting · ${index + 1}`)
    item.append(title, element('span', 'meta', [state, entry.resource?.toUpperCase(), entry.who].filter(Boolean).join(' · ')))
    if (index >= 0) {
      const grip = element('span', 'grip', '⠿')
      grip.title = t('Arraste para reordenar', 'Drag to reorder')
      grip.draggable = true
      grip.addEventListener('dragstart', (event) => {
        if (busy || !event.dataTransfer) { event.preventDefault(); return }
        dragged = identity(entry)
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', String(entry.pid))
        row.classList.add('dragging')
      })
      grip.addEventListener('dragend', () => { clearDrag(); void refresh() })
      body.append(grip)
      const dropSide = (event) => {
        const bounds = row.getBoundingClientRect()
        return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after'
      }
      row.addEventListener('dragover', (event) => {
        if (!dragged || dragged.pid === entry.pid) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        row.dataset.drop = dropSide(event)
      })
      row.addEventListener('dragleave', (event) => {
        if (!row.contains(event.relatedTarget)) delete row.dataset.drop
      })
      row.addEventListener('drop', (event) => {
        if (!dragged || dragged.pid === entry.pid) return
        event.preventDefault()
        const payload = { ...dragged, targetPid: entry.pid, targetOrder: identity(entry).order, side: dropSide(event) }
        clearDrag()
        void mutate('jobs.queue.drop', payload, 'moved')
      })
    }
    body.append(item)
    row.append(body)
    const actions = element('div', 'actions')
    if (index >= 0) {
      actions.append(
        action(t('Subir', 'Move up'), () => mutate('jobs.queue.move', { ...identity(entry), direction: 'up' }, 'moved'), index === 0, `up-${entry.pid}`),
        action(t('Descer', 'Move down'), () => mutate('jobs.queue.move', { ...identity(entry), direction: 'down' }, 'moved'), index === waiting.length - 1, `down-${entry.pid}`)
      )
    }
    actions.append(action(t('Cancelar', 'Cancel'), () => mutate('jobs.queue.stop', identity(entry), 'stopped'), false, `stop-${entry.pid}`))
    row.append(actions)
    return row
  }))
}

async function refresh() {
  if (dragged || busy) return
  const attempt = ++reading
  const focus = focusAfter || document.activeElement?.id
  try {
    const queue = await plugin.request('jobs.queue.list')
    if (attempt !== reading || dragged || busy) return
    render(queue)
    if (focus) document.getElementById(focus)?.focus()
    focusAfter = undefined
  } catch {
    if (attempt === reading) message.textContent = t('Não foi possível ler a fila.', 'Could not read the queue.')
  }
}

plugin.on('jobs.changed', () => void refresh())
void refresh()
