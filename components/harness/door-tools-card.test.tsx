// The Tools card's web part: the allowlist, the suggested sites as one-click chips, and the mode.
// What the choices mean is the launcher's: every change the card makes is put through its parser.
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SUGGESTED_WEB } from '@/lib/core/tools/web'
import { parseConfig, policyFor, type LabConfig, type ToolsConfig } from '@/lib/lab/pi-discord/config'
import type { LauncherHarness } from '@/lib/lab/pi-discord/harnesses'
import { DoorToolsCard, withWeb } from './door-tools-card'

const RULES = parseConfig({
  agentId: 'pi-one',
  discord: { guildId: '700000000000000001', channelId: '710000000000000001', adminUserIds: ['800000000000000001'] },
  budget: { monthlyUsd: 5 },
  model: { baseUrl: 'https://model.example/v1', id: 'lab/model', usdPerMTokIn: 1, usdPerMTokOut: 5 },
}).config as LabConfig

function renderCard(rules: LabConfig = RULES, harness?: LauncherHarness) {
  const onChange = vi.fn<(tools: ToolsConfig) => void>()
  render(<DoorToolsCard rules={rules} harness={harness} onChange={onChange} />)
  return { onChange, web: screen.getByTestId('door-web') }
}

describe('Tools card: web pages', () => {
  it('is off by default, with the suggested sites offered as chips and none switched on', () => {
    const { web } = renderCard()
    expect(within(web).queryByRole('list', { name: 'Allowed sites' })).toBeNull()
    expect((document.querySelector('select[name="tools.web.mode"]') as HTMLSelectElement).value).toBe('off')
    expect(document.querySelector('select[name="tools.web.approval"]')).toBeNull()
    expect((document.querySelector('input[name="tools.web.search"]') as HTMLInputElement).checked).toBe(false)
    const chips = within(web).getAllByRole('button', { name: /^\+ / })
    expect(chips.map((c) => c.textContent)).toEqual(SUGGESTED_WEB.map((s) => `+ ${s.label}`))
  })

  it('a chip adds its sites, and the launcher takes what the card wrote', () => {
    const { web, onChange } = renderCard()
    fireEvent.click(within(web).getByRole('button', { name: '+ Wikipedia (English)' }))
    const tools = onChange.mock.calls[0][0]
    expect(tools.web).toEqual({ allow: ['en.wikipedia.org'] })
    const parsed = parseConfig({ ...RULES, tools })
    expect(parsed.errors).toEqual([])
    expect(policyFor(parsed.config!).tools.allow).toEqual(['network'])
  })

  it('every chip, all at once, is a list the launcher takes', () => {
    const tools = withWeb(undefined, { allow: SUGGESTED_WEB.flatMap((s) => s.entries), approval: 'ask' })
    expect(parseConfig({ ...RULES, tools }).errors).toEqual([])
  })

  it('a typed site is added as the door will read it, and one it will not take is not added', () => {
    const { web, onChange } = renderCard()
    const input = within(web).getByRole('textbox', { name: 'Add a site' })
    fireEvent.change(input, { target: { value: '*.example.org' } })
    expect(within(web).getByRole('button', { name: 'Add' })).toBeDisabled()
    expect(web).toHaveTextContent('That is not a site the door takes')
    fireEvent.change(input, { target: { value: 'https://Docs.Example.org/Guide/' } })
    fireEvent.click(within(web).getByRole('button', { name: 'Add' }))
    expect(onChange.mock.calls[0][0].web).toEqual({ allow: ['docs.example.org/Guide'] })
  })

  it('a listed site can be removed, and with none left the web is off again', () => {
    const rules = { ...RULES, tools: withWeb(undefined, { allow: ['en.wikipedia.org'], approval: 'ask' }) }
    const { web, onChange } = renderCard(rules)
    expect((document.querySelector('select[name="tools.web.approval"]') as HTMLSelectElement).value).toBe('ask')
    expect(document.querySelector('input[name="tools.approvalSeconds"]')).not.toBeNull()
    fireEvent.click(within(web).getByRole('button', { name: 'Remove en.wikipedia.org' }))
    expect(onChange.mock.calls[0][0].web).toBeUndefined()
  })

  it('an agent that hears anyone can still be given web pages; a harness that is not given the web cannot', () => {
    renderCard({ ...RULES, discord: { ...RULES.discord, anyoneInChannel: true } })
    expect(screen.getByRole('button', { name: '+ Stack Overflow' })).toBeEnabled()
    for (const harness of ['letta-code', 'opencode'] as const) {
      document.body.innerHTML = ''
      const { web } = renderCard(RULES, harness)
      expect(screen.queryByRole('button', { name: '+ Stack Overflow' }), harness).toBeNull()
      expect((within(web).getByRole('combobox', { name: 'Web' }) as HTMLSelectElement).disabled, harness).toBe(true)
      expect((within(web).getByRole('checkbox') as HTMLInputElement).disabled, harness).toBe(true)
    }
  })

  it('the public web and search are chosen here, and the launcher takes what the card wrote', () => {
    const { onChange } = renderCard()
    fireEvent.change(document.querySelector('select[name="tools.web.mode"]')!, { target: { value: 'public' } })
    const tools = onChange.mock.calls[0][0]
    expect(tools.web).toEqual({ allow: [], mode: 'public' })
    expect(policyFor(parseConfig({ ...RULES, tools }).config!).egress.default).toBe('public')
  })

  it('public rooms ask for each address by default; "Open web" writes anyoneRooms and the launcher opens the web there', () => {
    const anyone = { ...RULES, discord: { ...RULES.discord, anyoneInChannel: true } }
    // Listed sites: there is nothing to choose.
    renderCard({ ...anyone, tools: withWeb(undefined, { allow: ['en.wikipedia.org'] }) })
    expect(document.querySelector('select[name="tools.web.anyoneRooms"]')).toBeNull()
    document.body.innerHTML = ''
    const { onChange } = renderCard({ ...anyone, tools: withWeb(undefined, { mode: 'public', approval: 'ask' }) })
    const select = document.querySelector('select[name="tools.web.anyoneRooms"]') as HTMLSelectElement
    expect(select.value).toBe('ask')
    fireEvent.change(select, { target: { value: 'open' } })
    const tools = { ...onChange.mock.calls[0][0], web: { ...onChange.mock.calls[0][0].web!, approval: 'allow' as const } }
    expect(tools.web.anyoneRooms).toBe('open')
    const { config, errors } = parseConfig({ ...anyone, tools })
    expect(errors).toEqual([])
    expect(policyFor(config!).egress.openToAnyone).toBe(true)
    // Back to ask: the field is left out, as it always was.
    expect(withWeb(tools, { anyoneRooms: 'ask' }).web).not.toHaveProperty('anyoneRooms')
  })

  it('search asks for its key file, which goes to the record\'s secrets, not the rules', () => {
    const onSearchKeyFile = vi.fn()
    const onChange = vi.fn<(tools: ToolsConfig) => void>()
    const rules = { ...RULES, tools: withWeb(undefined, { allow: ['en.wikipedia.org'], search: true }) }
    render(<DoorToolsCard rules={rules} onChange={onChange} searchKeyFile="" onSearchKeyFile={onSearchKeyFile} />)
    fireEvent.change(document.querySelector('input[name="secrets.searchKeyFile"]')!, { target: { value: '/keys/search' } })
    expect(onSearchKeyFile).toHaveBeenCalledWith('/keys/search')
    expect(JSON.stringify(rules.tools)).not.toContain('/keys')
    fireEvent.click(document.querySelector('input[name="tools.web.search"]')!)
    expect(onChange.mock.calls[0][0].web).toEqual({ allow: ['en.wikipedia.org'] })
  })
})

// The three cell tools, for a harness that is given some of the choices and not others. Every choice the
// card offers is put through the launcher's parser, and every choice it does not offer is one the parser refuses.
describe('Tools card: an OpenCode agent', () => {
  const OC = parseConfig({ ...RULES, harness: 'opencode' }).config as LabConfig
  const selects = (card: HTMLElement) => Object.fromEntries((within(card).getAllByRole('combobox') as HTMLSelectElement[]).filter((el) => !el.name.startsWith('tools.web.'))
    .map((el) => [el.name, { value: el.value, disabled: el.disabled, offered: [...el.options].filter((o) => !o.disabled).map((o) => o.value) }]))
  const card = () => screen.getByTestId('door-tools-card')

  it('offers the shell and file writing as off or asking, never allowed, and reading files as allowed only with the shell off', () => {
    renderCard(OC, 'opencode')
    expect(selects(card())).toEqual({
      'tools.file_read': { value: 'never', disabled: false, offered: ['never', 'ask', 'allow'] },
      'tools.file_write': { value: 'never', disabled: false, offered: ['never', 'ask'] },
      'tools.shell': { value: 'never', disabled: false, offered: ['never', 'ask'] },
    })
    expect(card()).toHaveTextContent('OpenCode runs its own tools, so every shell command and every file write waits for an admin')
    expect(card()).toHaveTextContent('The web and web search are not built for OpenCode.')
    document.body.innerHTML = ''
    renderCard({ ...OC, tools: { enabled: ['shell', 'file_read'], mode: {}, approvalSeconds: 120 } }, 'opencode')
    expect(selects(card())['tools.file_read']).toEqual({ value: 'ask', disabled: false, offered: ['never', 'ask'] })
    // Pi, with the same record, reads files without asking and may be given every mode.
    document.body.innerHTML = ''
    renderCard({ ...RULES, tools: { enabled: ['shell', 'file_read'], mode: {}, approvalSeconds: 120 } })
    expect(selects(card())['tools.file_read']).toEqual({ value: 'allow', disabled: false, offered: ['never', 'ask', 'allow'] })
    expect(selects(card())['tools.shell'].offered).toEqual(['never', 'ask', 'allow'])
  })

  it('switching the shell on brings reading files down to ask, and the launcher takes what the card wrote', () => {
    const { onChange } = renderCard({ ...OC, tools: { enabled: ['file_read'], mode: { file_read: 'allow' }, approvalSeconds: 120 } }, 'opencode')
    fireEvent.change(within(card()).getByRole('combobox', { name: 'Shell' }), { target: { value: 'ask' } })
    const wrote = onChange.mock.calls[0][0]
    expect(wrote).toEqual({ enabled: ['file_read', 'shell'], mode: { file_read: 'ask', shell: 'ask' }, approvalSeconds: 120 })
    const parsed = parseConfig({ ...OC, tools: wrote })
    expect(parsed.errors).toEqual([])
    expect(policyFor(parsed.config!).tools).toMatchObject({ allow: [], ask: ['file_read', 'shell'] })
    // Left as it was, the same record is one the launcher refuses: the card is why it never gets there.
    expect(parseConfig({ ...OC, tools: { ...wrote, mode: { file_read: 'allow', shell: 'ask' } } }).errors[0]).toMatch(/^tools\.mode\.file_read: on OpenCode, with the shell on/)
  })

  it('with the shell on it has one list of commands, the ones that never run, and how long an admin has', () => {
    const { onChange } = renderCard({ ...OC, tools: { enabled: ['shell'], mode: { shell: 'ask' }, approvalSeconds: 120 } }, 'opencode')
    const lists = within(card()).getByTestId('door-command-lists')
    expect(within(lists).getAllByRole('textbox').map((el) => (el as HTMLTextAreaElement).name)).toEqual(['tools.commands.block'])
    expect(lists).toHaveTextContent('None runs without a yes.')
    expect(lists).not.toHaveTextContent('Run without asking')
    expect(within(card()).getByRole('spinbutton')).toHaveValue(120)
    const block = within(lists).getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(block, { target: { value: 'dd curl' } })
    fireEvent.blur(block)
    const wrote = onChange.mock.calls[0][0]
    expect(wrote.commands).toEqual({ allow: [], block: ['dd', 'curl'] })
    expect(parseConfig({ ...OC, tools: wrote }).errors).toEqual([])
  })

  it('is switched off, with the reason, while another channel hears anyone or has fewer tools', () => {
    const other = '710000000000000002'
    for (const rules of [{ tools: 'none' }, { anyoneInChannel: true, tools: 'none' }] as const) {
      document.body.innerHTML = ''
      const two = parseConfig({ ...OC, discord: { ...OC.discord, channelIds: [OC.discord.channelId, other], perChannel: { [other]: rules } } })
      expect(two.errors).toEqual([])
      renderCard(two.config!, 'opencode')
      expect(Object.values(selects(card())).map((s) => [s.value, s.disabled])).toEqual([['never', true], ['never', true], ['never', true]])
      expect(within(card()).getAllByRole('note')[0]).toHaveTextContent('OpenCode has one cell for every channel')
      // What the card will not offer there is what the launcher refuses.
      expect(parseConfig({ ...two.config!, tools: { enabled: ['shell'], mode: { shell: 'ask' }, approvalSeconds: 120 } }).errors[0]).toMatch(/OpenCode has one cell for every channel/)
    }
    // Pi puts such a channel in a second cell, so its card stays on.
    document.body.innerHTML = ''
    const pi = parseConfig({ ...RULES, discord: { ...RULES.discord, channelIds: [RULES.discord.channelId, other], perChannel: { [other]: { tools: 'none' } } } }).config!
    renderCard(pi)
    expect(Object.values(selects(card())).every((s) => !s.disabled)).toBe(true)
  })

  it('a Letta Code agent is offered none of it', () => {
    renderCard(parseConfig({ ...RULES, harness: 'letta-code' }).config as LabConfig, 'letta-code')
    expect(Object.values(selects(card())).map((s) => [s.value, s.disabled])).toEqual([['never', true], ['never', true], ['never', true]])
    expect(within(card()).getByRole('note')).toHaveTextContent('The launcher gives Letta Code no tools.')
    expect(within(card()).queryByTestId('door-command-lists')).toBeNull()
  })
})
