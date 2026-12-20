import { useEffect, useState } from 'react'
import { FaGithub } from 'react-icons/fa'
import { LuBraces } from 'react-icons/lu'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useEnvironmentsBase } from '@/hooks/useEnvironmentsBase'
import { IconAdd, IconBranch, IconChevronRight, IconClose, IconLayers, IconDelete, IconEye, IconEyeOff, IconFile, IconFolder, IconGlobe, IconMore, IconSearch } from '@/icons'
import ChipSelect from '@/components/tasks/ChipSelect'
import Segmented from '@/components/ui/Segmented'
import Button, { IconButton } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/Card'
import { cardClass, rowsClass, SettingRow, SettingsSection } from '@/components/settings/SettingsFrame'
import Dialog from '@/components/ui/Dialog'
import Menu, { MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/Menu'
import { Loading } from '@/components/ui/Spinner'
import { buttonClass, fieldClass } from '@/components/ui/classes'
import { cx } from '@/components/ui/cx'
import { useGithubRepos, useGithubStatus, useRepoBranches } from '@/hooks/useGithub'
import {
  useCreateEnvironment,
  useDeleteEnvironment,
  useEnvironment,
  useUpdateEnvironment,
  type Environment,
  type RepoScripts,
} from '@/hooks/useEnvironments'
import api from '@/lib/api'
import { apiErrorMessage } from '@/lib/apiError'
import { parseDotenv } from '@/lib/dotenv'
import { toast } from '@/lib/toast'

/** /environments/new, or /environments/:id to edit one. */
export default function EnvironmentPage() {
  const base = useEnvironmentsBase()
  const { environmentId } = useParams()
  const environment = useEnvironment(environmentId)

  if (!environmentId) return <EnvironmentForm />
  if (environment.isLoading) return <Loading className="py-32" />
  if (!environment.data) {
    return (
      <EmptyState title="Environment not found" description={apiErrorMessage(environment.error, 'It may have been deleted.')}>
        <Link to={base} className="text-sm font-medium underline underline-offset-4">
          All environments
        </Link>
      </EmptyState>
    )
  }
  // Keyed: the form starts from what's saved.
  return <EnvironmentForm key={environment.data.updatedAt} environment={environment.data} />
}

/** A variable: shared by every repo (repo ''), or one repo's own ("owner/name"), written to a .env in its folder. */
type VarRow = { id: string; key: string; value: string; saved: boolean; repo: string }
/** Each row's own identity (for showing its value): never its name, which new rows share (empty). */
const newRowId = () => crypto.randomUUID()
const rowId = (row: Pick<VarRow, 'id'>) => row.id
type RepoRow = { fullName: string; branch: string }

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** Repos one environment can hold (the server's limit). */
const MAX_REPOS = 10

function EnvironmentForm({ environment }: { environment?: Environment }) {
  const base = useEnvironmentsBase()
  const navigate = useNavigate()
  const github = useGithubStatus()
  const githubReady = github.data?.configured === true && github.data.connected && !github.data.needsReconnect
  const repos = useGithubRepos(githubReady)
  const create = useCreateEnvironment()
  const update = useUpdateEnvironment(environment?.id ?? '')
  const remove = useDeleteEnvironment()

  const [name, setName] = useState(environment?.name ?? '')
  const [repoRows, setRepoRows] = useState<RepoRow[]>(
    environment?.repos.map((r) => ({ fullName: r.fullName, branch: r.baseBranch ?? '' })) ?? [{ fullName: '', branch: '' }],
  )
  const [setupScript, setSetupScript] = useState(environment?.setupScript ?? '')
  const [updateScript, setUpdateScript] = useState(environment?.updateScript ?? '')
  const [startScript, setStartScript] = useState(environment?.startScript ?? '')
  const [githubAccess, setGithubAccess] = useState(environment?.githubAccess ?? {
    contents: 'write' as const, issues: 'off' as const, pull_requests: 'write' as const,
  })
  const [newBranchPerTask, setNewBranchPerTask] = useState(environment?.newBranchPerTask ?? false)
  // Each repo's own scripts, run in its folder; and which scripts the boxes show ('' the environment's).
  const [repoScripts, setRepoScripts] = useState<Record<string, RepoScripts>>(environment?.repoScripts ?? {})
  const [scriptFor, setScriptFor] = useState('')
  const [importing, setImporting] = useState(false)
  const [vars, setVars] = useState<VarRow[]>(() => [
    ...(environment?.envVarNames.map((key) => ({ id: newRowId(), key, value: '', saved: true, repo: '' })) ?? []),
    ...Object.entries(environment?.repoEnvVarNames ?? {}).flatMap(([repo, keys]) =>
      keys.map((key) => ({ id: newRowId(), key, value: '', saved: true, repo })),
    ),
  ])
  // The saved values, fetched on their own (never cached), filled into rows not touched yet.
  useEffect(() => {
    if (!environment || (!environment.envVarNames.length && !Object.keys(environment.repoEnvVarNames).length)) return
    let cancelled = false
    api
      .get(`/environments/${environment.id}/env-vars`)
      .then(({ data }) => {
        if (cancelled) return
        const { shared, repos } = data.data as { shared: Record<string, string>; repos: Record<string, Record<string, string>> }
        setVars((rows) =>
          rows.map((row) => {
            const value = row.repo ? repos[row.repo]?.[row.key] : shared[row.key]
            return row.saved && !row.value && value !== undefined ? { ...row, value } : row
          }),
        )
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [environment?.id, environment?.envVarNames, environment?.repoEnvVarNames])
  // Values are hidden until you show them, one row at a time.
  const [shown, setShown] = useState<Set<string>>(new Set())
  const [confirmDelete, setConfirmDelete] = useState(false)

  const picked = repoRows.filter((row) => row.fullName)
  const setRow = (index: number, next: Partial<RepoRow>) =>
    setRepoRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...next } : row)))
  const badVar = vars.find((row) => row.key.trim() && !VAR_NAME.test(row.key.trim()))
  // The same name twice for the same repos (or twice shared).
  const twice = vars.find((row, i) => row.key.trim() && vars.findIndex((r) => r.key.trim() === row.key.trim() && r.repo === row.repo) !== i)
  /** Repos a variable can be for: those picked above. */
  const repoNames = picked.map((row) => row.fullName)

  // Scripts: the environment's (''), a repo's root ("owner/name", ./) or a folder in it ("owner/name#core").
  // With one repo, its root is the environment's own place, so '' stands for it.
  const [newFolders, setNewFolders] = useState<string[]>([])
  const [folderDialog, setFolderDialog] = useState(false)
  const scriptPlaces = [
    '',
    ...repoNames.flatMap((repo) => [
      ...(repoNames.length > 1 ? [repo] : []),
      ...[
        ...new Set(
          [...Object.keys(repoScripts), ...newFolders].filter((key) => key.startsWith(`${repo}#`)),
        ),
      ].sort(),
    ]),
  ]
  const scriptTarget = scriptPlaces.includes(scriptFor) ? scriptFor : ''
  // In plain words: "Whole environment", "furlo" (the whole repo), "furlo › core" (a folder in it).
  const scriptLabel = (key: string) => {
    if (!key) return repoNames.length > 1 ? 'Whole environment' : (repoNames[0]?.split('/')[1] ?? 'Repo')
    const [repo = '', folder] = key.split('#')
    const name = repo.split('/')[1] ?? repo
    return folder ? `${name} › ${folder.split('/').join(' › ')}` : name
  }
  /** Where a place's scripts run, for the line under the setup box. */
  const scriptWhere = (key: string) => {
    const [repo = '', folder] = key.split('#')
    const name = repo.split('/')[1] ?? repo
    return folder ? `the ${folder} folder of ${name}` : name
  }
  const hasScripts = (key: string) =>
    !!(repoScripts[key]?.setup.trim() || repoScripts[key]?.update.trim() || repoScripts[key]?.start?.trim())
  const setScript = (which: 'setup' | 'update' | 'start', value: string) => {
    if (!scriptTarget) return { setup: setSetupScript, update: setUpdateScript, start: setStartScript }[which](value)
    setRepoScripts((all) => {
      const current = all[scriptTarget] ?? { setup: '', update: '', start: '' }
      return { ...all, [scriptTarget]: { ...current, [which]: value } }
    })
  }
  /** An example in the empty box: a repo's own commands, or with several repos, a cd into each. */
  const scriptExample = (which: 'setup' | 'update') => {
    const install = which === 'setup' ? 'pnpm install\npnpm build' : 'pnpm install'
    if (scriptTarget || repoNames.length < 2) return install
    const folders = repoNames.map((repo) => repo.split('/')[1]!)
    return folders.map((folder, i) => `cd ${i ? '../' : ''}${folder} && pnpm install`).join('\n')
  }

  // The variables list: one scope at a time (shared, or a repo's own), filtered by name.
  /**
   * Where a variable goes: '' shared (set on the sandbox), "owner/name" a repo's
   * root .env, "owner/name#core/.env" a file at that path in it.
   * The list shows them all, or one place ("all" or one of those).
   */
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  // Files made with "New env file…" that have no variables yet, so they can be picked.
  const [newFiles, setNewFiles] = useState<string[]>([])
  const [newFileOpen, setNewFileOpen] = useState(false)
  /** Every place a variable can go: shared, then each repo's root .env and its other files. */
  const places = [
    '',
    ...repoNames.flatMap((repo) => [
      repo,
      ...[
        ...new Set([
          ...vars.filter((row) => row.repo.startsWith(`${repo}#`)).map((row) => row.repo),
          ...newFiles.filter((key) => key.startsWith(`${repo}#`)),
        ]),
      ].sort(),
    ]),
  ]
  // A repo (or file) gone from the environment: back to all.
  if (filter !== 'all' && !places.includes(filter)) setFilter('all')
  const countIn = (key: string) => vars.filter((row) => row.repo === key && row.key.trim()).length
  const visible = vars
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => (filter === 'all' || row.repo === filter) && (!query || row.key.toLowerCase().includes(query.trim().toLowerCase())))
  const placeOptions = places.map((key) => ({ value: key, label: placeLabel(key), hint: key ? undefined : 'every repo' }))
  const newFileAction = { label: 'New env file…', icon: <IconAdd />, onSelect: () => setNewFileOpen(true) }
  const setVar = (index: number, change: Partial<VarRow>) => setVars((rows) => rows.map((r, i) => (i === index ? { ...r, ...change } : r)))
  const addVar = (place = filter === 'all' ? '' : filter) => {
    setQuery('')
    setVars((rows) => [...rows, { id: newRowId(), key: '', value: '', saved: false, repo: place }])
  }
  /** What the list shows: one group per place with rows, in places order (just the one when filtered). */
  const groups = (filter === 'all' ? places : [filter])
    .map((place) => ({ place, rows: visible.filter(({ row }) => row.repo === place) }))
    .filter((group) => group.rows.length > 0)
  const toggleShown = (row: VarRow) =>
    setShown((current) => {
      const next = new Set(current)
      if (next.has(rowId(row))) next.delete(rowId(row))
      else next.add(rowId(row))
      return next
    })
  const allShown = visible.length > 0 && visible.every(({ row }) => shown.has(rowId(row)))
  const toggleAll = (show: boolean) =>
    setShown((current) => {
      const next = new Set(current)
      for (const { row } of visible) {
        if (show) next.add(rowId(row))
        else next.delete(rowId(row))
      }
      return next
    })
  const saving = create.isPending || update.isPending

  const save = async () => {
    if (!picked.length) return toast.error('Pick a repository')
    if (badVar) return toast.error(`${badVar.key} isn't a valid variable name`)
    if (twice) return toast.error(`${twice.key} is there twice${twice.repo ? ` for ${twice.repo}` : ''}`)
    // A saved variable left blank keeps its value.
    const entry = (row: VarRow) => [row.key.trim(), row.saved && !row.value ? null : row.value] as const
    const named = vars.filter((row) => row.key.trim())
    const envVars = Object.fromEntries(named.filter((row) => !row.repo).map(entry))
    // Only for repos still in the environment.
    // Every file of every repo still in the environment (its root .env too, so emptying it clears it).
    const repoKeys = [
      ...new Set([
        ...repoNames,
        ...named.map((row) => row.repo).filter((key) => key && repoNames.some((repo) => key.startsWith(`${repo}#`))),
      ]),
    ]
    const repoEnvVars = Object.fromEntries(
      repoKeys.map((key) => [key, Object.fromEntries(named.filter((row) => row.repo === key).map(entry))]),
    )
    const input = {
      name: name.trim(),
      repos: picked.map((row) => ({ fullName: row.fullName, baseBranch: row.branch.trim() || null })),
      setupScript,
      updateScript,
      startScript,
      githubAccess,
      newBranchPerTask,
      // Only repos still in the environment (their roots and folders).
      repoScripts: Object.fromEntries(
        Object.entries(repoScripts).filter(([key]) => repoNames.includes(key.split('#')[0]!)),
      ),
      envVars,
      repoEnvVars,
    }
    try {
      if (environment) {
        await update.mutateAsync(input)
        toast.success('Environment saved')
      } else {
        const created = await create.mutateAsync(input)
        toast.success('Environment created', { description: 'The first task in it builds the machine.' })
        // Made from onboarding: back to it, to finish.
        const fromOnboarding = new URLSearchParams(window.location.search).get('from') === 'onboarding'
        navigate(fromOnboarding ? '/onboarding' : `${base}/${created.id}`, { replace: true })
      }
    } catch (error) {
      toast.error("Couldn't save", { description: apiErrorMessage(error) })
    }
  }

  const onDelete = async () => {
    if (!environment) return
    setConfirmDelete(false)
    navigate(base, { replace: true })
    try {
      await remove.mutateAsync(environment.id)
      toast.success('Environment deleted')
    } catch (error) {
      toast.error("Couldn't delete", { description: apiErrorMessage(error) })
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-3 pb-8 md:py-8">
      <Link
        to={base}
        className="-ml-2 inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[13px] text-fg-muted transition-colors hover:bg-wash hover:text-foreground"
      >
        <IconChevronRight className="size-3.5 rotate-180" /> Environments
      </Link>

      <header className="mt-6 flex items-center gap-3">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-wash text-fg-muted [&>svg]:size-5">
          <IconLayers />
        </span>
        <div className="min-w-0">
          <h1 className="truncate text-[20px] font-semibold tracking-[-0.02em]">{environment ? environment.name : 'New environment'}</h1>
          <p className="text-[13px] text-fg-muted">
            Where tasks run: the repos they clone, and the variables they need.
          </p>
        </div>
      </header>

      <SettingsSection>
        <div className={rowsClass}>
          <SettingRow title="Name" description="Shown in the task box.">
            <input
              id="env-name"
              aria-label="Name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={picked.map((row) => row.fullName).join(', ') || 'my-app'}
              maxLength={80}
              className={fieldClass('sm', 'w-full sm:max-w-64')}
            />
          </SettingRow>
        </div>
      </SettingsSection>

      <SettingsSection
        title="Repositories"
        description="Cloned into their own folders. One pull request each."
        action={
          <Button
            size="sm"
            icon={<IconAdd />}
            disabled={repoRows.length >= MAX_REPOS}
            onClick={() => setRepoRows((rows) => [...rows, { fullName: '', branch: '' }])}
          >
            Add repository
          </Button>
        }
      >
        {/* Compact rows like the variables: the repo, a "from <branch>" tag only when it isn't the default, a menu. */}
        <div className={cx(cardClass, 'py-1.5')}>
          {repoRows.map((row, i) => (
            <div key={i} className="flex items-center gap-2 px-4 py-1">
              <div className="min-w-0 flex-1">
                <ChipSelect
                  variant="field"
                  small
                  label="Repository"
                  icon={<FaGithub />}
                  value={row.fullName}
                  onChange={(next) => setRow(i, { fullName: next })}
                  placeholder={githubReady ? 'Pick a repository' : 'Connect GitHub first'}
                  searchable={(repos.data?.length ?? 0) > 6}
                  menuWidth="w-96"
                  // A repo is in the list once.
                  options={(repos.data ?? [])
                    .filter((r) => r.fullName === row.fullName || !repoRows.some((other) => other.fullName === r.fullName))
                    .map((r) => ({ value: r.fullName, label: r.fullName, hint: r.canPush ? undefined : 'read-only' }))}
                />
              </div>
              {/* The branch tasks start from: the repo's real branches, its default unless another is picked. */}
              <div className="w-32 shrink-0 sm:w-44">
                <BranchSelect repo={row.fullName || null} value={row.branch} onChange={(branch) => setRow(i, { branch })} />
              </div>
              {repoRows.length > 1 && (
                <IconButton
                  label={`Remove ${row.fullName || 'repository'}`}
                  // Red on hover: it removes.
                  className="hover:bg-danger-soft! hover:text-danger!"
                  onClick={() => setRepoRows((rows) => rows.filter((_, j) => j !== i))}
                >
                  <IconClose />
                </IconButton>
              )}
            </div>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title="Branches" description="Where the agent commits and pushes.">
        <div className={rowsClass}>
          <SettingRow
            title="Work on"
            description={
              newBranchPerTask
                ? 'Each task gets its own branch; you merge it with a pull request.'
                : 'The base branch itself: the agent commits there and pushes straight to it.'
            }
          >
            <Segmented<'base' | 'own'>
              label="Where tasks work"
              size="sm"
              value={newBranchPerTask ? 'own' : 'base'}
              onChange={(value) => setNewBranchPerTask(value === 'own')}
              options={[
                { value: 'base', label: 'Base branch' },
                { value: 'own', label: 'Own branch' },
              ]}
            />
          </SettingRow>
        </div>
      </SettingsSection>

      <SettingsSection
        title="GitHub access"
        description="Applies to all repositories in this environment. The GitHub App must have the selected permissions. Existing tokens can remain valid for up to an hour. Personal tokens are independent."
      >
        <div className={rowsClass}>
          {(['contents', 'issues', 'pull_requests'] as const).map((key) => {
            const title = { contents: 'Repository contents', issues: 'Issues', pull_requests: 'Pull requests' }[key]
            return (
              <SettingRow key={key} title={title}>
                <Segmented<'off' | 'read' | 'write'>
                  label={title}
                  size="sm"
                  value={githubAccess[key]}
                  onChange={(value) => {
                    if (key === 'contents' && value === 'off') return
                    setGithubAccess({ ...githubAccess, [key]: value })
                  }}
                  options={[
                    ...(key === 'contents' ? [] : [{ value: 'off' as const, label: 'Off' }]),
                    { value: 'read', label: 'Read' },
                    { value: 'write', label: 'Read & write' },
                  ]}
                />
              </SettingRow>
            )
          })}
        </div>
      </SettingsSection>

      <SettingsSection
        title="Scripts"
        description="Bash, with your variables, when a task’s sandbox starts: the environment’s first, then each repo’s in its folder."
      >
        {/* Whose scripts the boxes edit: the environment's, a repo's root (./), or a folder in a repo (core/). */}
        {repoNames.length > 0 && (
          <div className="mb-3 w-64">
            <ChipSelect
              label="Scripts for"
              variant="field"
              small
              icon={scriptTarget.includes('#') ? <IconFolder /> : scriptTarget ? <FaGithub /> : <IconFolder />}
              value={scriptTarget}
              onChange={setScriptFor}
              menuWidth="w-64"
              searchable={scriptPlaces.length > 8}
              options={scriptPlaces.map((key) => ({
                value: key,
                label: scriptLabel(key),
                hint:
                  !key && repoNames.length > 1
                    ? 'all repos'
                    : key.includes('#')
                      ? hasScripts(key) ? 'folder · has scripts' : 'folder'
                      : hasScripts(key) || (!key && (setupScript.trim() || updateScript.trim() || startScript.trim()))
                        ? 'whole repo · has scripts'
                        : 'whole repo',
              }))}
              actions={[{ label: 'Add folder…', icon: <IconAdd />, onSelect: () => setFolderDialog(true) }]}
            />
          </div>
        )}
        <div className={rowsClass}>
          <ScriptRow
            key={`setup-${scriptTarget}`}
            id="env-setup"
            title="Setup script"
            line={
              scriptTarget
                ? `Runs in ${scriptWhere(scriptTarget)}. It must finish: no servers (pnpm dev) here.`
                : 'Install dependencies and tools. It must finish: no servers (pnpm dev) here.'
            }
            value={scriptTarget ? (repoScripts[scriptTarget]?.setup ?? '') : setupScript}
            onChange={(value) => setScript('setup', value)}
            placeholder={scriptExample('setup')}
          />
          <ScriptRow
            key={`update-${scriptTarget}`}
            id="env-update"
            title="Update script"
            line="Runs after setup. Keep it quick."
            value={scriptTarget ? (repoScripts[scriptTarget]?.update ?? '') : updateScript}
            onChange={(value) => setScript('update', value)}
            placeholder={scriptExample('update')}
            rows={2}
          />
          <ScriptRow
            key={`start-${scriptTarget}`}
            id="env-start"
            title="Start script"
            line="Runs in a terminal each time the sandbox starts, after the others. For dev servers: it can keep running."
            value={scriptTarget ? (repoScripts[scriptTarget]?.start ?? '') : startScript}
            onChange={(value) => setScript('start', value)}
            placeholder={scriptTarget || repoNames.length < 2 ? 'pnpm dev' : `cd ${repoNames[0]!.split('/')[1]} && pnpm dev`}
            rows={2}
          />
        </div>
      </SettingsSection>

      <FolderDialog
        open={folderDialog}
        repos={repoNames}
        onClose={() => setFolderDialog(false)}
        onCreate={(key) => {
          setNewFolders((folders) => [...new Set([...folders, key])])
          setScriptFor(key.includes('#') || repoNames.length > 1 ? key : '')
          setFolderDialog(false)
        }}
      />

      <SettingsSection
        title="Environment variables"
        description="Shared ones apply everywhere; the rest go in a repo's .env files. Encrypted."
        action={
          <div className="flex items-center gap-2">
            <Button size="sm" icon={<LuBraces />} onClick={() => setImporting(true)}>
              Raw Editor
            </Button>
            <Button size="sm" icon={<IconAdd />} onClick={() => addVar()}>
              Add variable
            </Button>
          </div>
        }
      >
        {/* One list of every variable, filtered by where it goes; each row says where. Built for hundreds. */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-52 shrink-0">
            <ChipSelect
              label="Show"
              icon={filter === 'all' ? <IconFolder /> : filter ? <IconFile /> : <IconGlobe />}
              value={filter}
              onChange={setFilter}
              variant="field"
              small
              mono={filter.length > 0 && filter !== 'all'}
              menuWidth="w-72"
              searchable={places.length > 8}
              options={[
                { value: 'all', label: 'All variables', hint: String(vars.filter((row) => row.key.trim()).length) },
                ...placeOptions.map((option) => ({ ...option, hint: String(countIn(option.value)) })),
              ]}
              actions={repoNames.length ? [newFileAction] : undefined}
            />
          </div>
          <label className={fieldClass('sm', 'flex min-w-40 flex-1 items-center gap-2')}>
            <IconSearch className="size-4 shrink-0 text-fg-subtle" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by name"
              spellCheck={false}
              aria-label="Search variables"
              className="min-w-0 flex-1 bg-transparent outline-none"
            />
          </label>
          <IconButton label={allShown ? 'Hide values' : 'Show values'} onClick={() => toggleAll(!allShown)}>
            {allShown ? <IconEyeOff /> : <IconEye />}
          </IconButton>
        </div>

        <div className={cx(cardClass, 'mt-3 py-1.5')}>
          {groups.length === 0 ? (
            <div className="flex flex-col items-center px-6 py-10 text-center">
              <span className="grid size-10 place-items-center rounded-xl bg-wash text-fg-muted">
                {query ? <IconSearch className="size-4.5" /> : <LuBraces className="size-4.5" />}
              </span>
              <p className="mt-3 text-[13.5px] font-medium">{query ? 'No matches' : 'No variables yet'}</p>
              <p className="mt-1 max-w-sm text-[12.5px] text-fg-muted">
                {query
                  ? `Nothing named like “${query}”${filter === 'all' ? '' : ` in ${placeLabel(filter)}`}.`
                  : 'Add them one by one, or paste a whole .env file in the Raw Editor.'}
              </p>
            </div>
          ) : (
            groups.map(({ place, rows }, groupIndex) => (
              <section key={place || 'shared'} className={cx(groupIndex > 0 && 'mt-1.5 border-t border-border pt-1.5')}>
                {/* Headings only when everything shows: a filtered list is one place already. */}
                {filter === 'all' && (
                  <header className="flex h-8 items-center gap-2 px-4 text-[12px] text-fg-muted [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-fg-subtle">
                    {place ? <IconFile /> : <IconGlobe />}
                    <span className={cx('min-w-0 truncate font-medium', place && 'font-mono')}>{placeLabel(place)}</span>
                    <span className="text-fg-subtle tabular-nums">{countIn(place)}</span>
                    {!place && <span className="text-fg-faint">· every repo</span>}
                    <IconButton label={`Add to ${placeLabel(place)}`} className="ml-auto" onClick={() => addVar(place)}>
                      <IconAdd />
                    </IconButton>
                  </header>
                )}
                {rows.map(({ row, index }) => (
                  <div key={row.id} className="flex items-center gap-2 px-4 py-1">
                    <input
                      value={row.key}
                      onChange={(event) => setVar(index, { key: event.target.value, saved: false })}
                      placeholder="NAME"
                      spellCheck={false}
                      aria-label="Variable name"
                      className={fieldClass(
                        'sm',
                        cx('w-2/5 min-w-0 font-mono text-[12.5px]', row.key.trim() && !VAR_NAME.test(row.key.trim()) && 'text-danger'),
                      )}
                    />
                    <input
                      value={row.value}
                      onChange={(event) => setVar(index, { value: event.target.value })}
                      placeholder={row.saved ? 'Loading…' : 'value'}
                      spellCheck={false}
                      type={shown.has(rowId(row)) ? 'text' : 'password'}
                      autoComplete="off"
                      aria-label={`Value of ${row.key || 'variable'}`}
                      className={fieldClass('sm', 'min-w-0 flex-1 font-mono text-[12.5px]')}
                    />
                    <IconButton label={shown.has(rowId(row)) ? 'Hide value' : 'Show value'} onClick={() => toggleShown(row)}>
                      {shown.has(rowId(row)) ? <IconEyeOff /> : <IconEye />}
                    </IconButton>
                    <Menu
                      width="w-64 max-h-80 overflow-y-auto"
                      trigger={(props) => (
                        <IconButton {...props} label={`${row.key || 'Variable'} options`}>
                          <IconMore />
                        </IconButton>
                      )}
                    >
                      {places.length > 1 && (
                        <>
                          <MenuLabel>Move to</MenuLabel>
                          {places
                            .filter((place) => place !== row.repo)
                            .map((place) => (
                              <MenuItem key={place || 'shared'} icon={place ? <IconFile /> : <IconGlobe />} onSelect={() => setVar(index, { repo: place, saved: false })}>
                                <span className={place ? 'font-mono text-[12.5px]' : undefined}>{placeLabel(place)}</span>
                              </MenuItem>
                            ))}
                          <MenuSeparator />
                        </>
                      )}
                      <MenuItem icon={<IconDelete />} danger onSelect={() => setVars((all) => all.filter((_, i) => i !== index))}>
                        Remove
                      </MenuItem>
                    </Menu>
                  </div>
                ))}
              </section>
            ))
          )}
        </div>
      </SettingsSection>

      <NewEnvFileDialog
        open={newFileOpen}
        repos={repoNames}
        onClose={() => setNewFileOpen(false)}
        onCreate={(key) => {
          if (key.includes('#')) setNewFiles((files) => [...new Set([...files, key])])
          setFilter(key)
          setNewFileOpen(false)
        }}
      />

      <RawEnvEditor
        open={importing}
        scope={filter}
        rows={filter === 'all' ? vars : vars.filter((row) => row.repo === filter)}
        repos={repoNames}
        onClose={() => setImporting(false)}
        onSave={(rows) => setVars((all) => (filter === 'all' ? rows : [...all.filter((row) => row.repo !== filter), ...rows]))}
      />

      <div className="mt-10 flex items-center gap-2">
        {environment && (
          <Button variant="danger-ghost" size="sm" icon={<IconDelete />} onClick={() => setConfirmDelete(true)}>
            Delete environment
          </Button>
        )}
        <span className="flex-1" />
        <Button variant="primary" size="sm" loading={saving} onClick={save} disabled={!picked.length}>
          {environment ? 'Save changes' : 'Create environment'}
        </Button>
      </div>

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${environment?.name}?`}
        description="Tasks already in it keep working from their repos."
        width="sm"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" icon={<IconDelete />} onClick={onDelete}>
              Delete
            </Button>
          </>
        }
      />
    </div>
  )
}

/** A row that adds one more of something to the card above it. */
/**
 * Variables as text, NAME=value a line, like Railway's raw editor: paste a
 * whole .env file, or edit the list in place. For one place, just its lines;
 * for all of them, shared ones at the top and each file under a `# furlo/core/.env`
 * line. A line taken out takes the variable out.
 */
function RawEnvEditor({
  open,
  scope,
  rows,
  repos,
  onClose,
  onSave,
}: {
  open: boolean
  /** "all", or one place ('' shared, "owner/name", "owner/name#path"). */
  scope: string
  rows: VarRow[]
  repos: string[]
  onClose: () => void
  onSave: (rows: VarRow[]) => void
}) {
  const all = scope === 'all'
  const [text, setText] = useState('')
  // Filled from the list each time it opens.
  const [wasOpen, setWasOpen] = useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setText(all ? toSections(rows) : rows.filter((row) => row.key.trim()).map(dotenvLine).join('\n'))
  }
  const parsed = all ? fromSections(text, repos) : parseDotenv(text).map(([key, value]) => ({ key, value, repo: scope }))
  // Keeps each kept row's identity (and so its eye) and whether it's saved.
  const byPlace = new Map(rows.map((row) => [`${row.repo}\u0000${row.key.trim()}`, row]))

  const pickFile = async (file: File | undefined) => {
    if (!file) return
    if (file.size > 256 * 1024) return toast.error('That file is too big for a .env file')
    const added = await file.text()
    setText((current) => (current.trim() ? `${current.trimEnd()}\n${added}` : added))
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      width="lg"
      title={all ? 'Raw Editor · All variables' : `Raw Editor · ${placeLabel(scope)}`}
      description={
        all
          ? 'One NAME=value a line. Shared ones at the top; a file’s under its “# furlo/core/.env” line. Remove a line to remove the variable.'
          : 'One NAME=value a line; paste the whole file. Remove a line to remove the variable.'
      }
      footer={
        <>
          <label className="mr-auto">
            <span className={buttonClass({ size: 'sm', variant: 'ghost', className: 'cursor-pointer' })}>
              <IconFile /> Add from file
            </span>
            <input
              type="file"
              className="sr-only"
              onChange={(event) => {
                void pickFile(event.target.files?.[0])
                event.target.value = ''
              }}
            />
          </label>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              onSave(
                parsed.map(({ key, value, repo }) => {
                  const before = byPlace.get(`${repo}\u0000${key}`)
                  return { id: before?.id ?? newRowId(), key, value, repo, saved: !!before?.saved && !value }
                }),
              )
              onClose()
            }}
          >
            Update variables
          </Button>
        </>
      }
    >
      <textarea
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        spellCheck={false}
        placeholder={'DATABASE_URL=postgres://…\nAPI_KEY=sk-…'}
        className={fieldClass('md', 'h-80 resize-none py-2.5 font-mono text-[12.5px] leading-5')}
      />
      <p className="mt-2 text-[12px] text-fg-subtle tabular-nums">
        {parsed.length} variable{parsed.length === 1 ? '' : 's'}
      </p>
    </Dialog>
  )
}

/** Everything as .env text: shared first, then a `# owner/name/path` section per file. */
const toSections = (rows: VarRow[]) => {
  const named = rows.filter((row) => row.key.trim())
  const keys = [...new Set(named.map((row) => row.repo))].sort()
  return keys
    .map((key) => {
      const lines = named.filter((row) => row.repo === key).map(dotenvLine).join('\n')
      return key ? `# ${sectionName(key)}\n${lines}` : lines
    })
    .join('\n\n')
}

/** A file's section heading: its repo and path, "owner/name/core/.env". */
const sectionName = (key: string) => {
  const [repo = '', path = '.env'] = key.split('#')
  return `${repo}/${path}`
}

/** Back from text: a `# owner/name/path` line naming one of the repos starts that file's section. */
const fromSections = (text: string, repos: string[]) => {
  const rows: { key: string; value: string; repo: string }[] = []
  let place = ''
  let chunk: string[] = []
  const flush = () => {
    for (const [key, value] of parseDotenv(chunk.join('\n'))) {
      const at = rows.findIndex((row) => row.key === key && row.repo === place)
      if (at >= 0) rows[at] = { key, value, repo: place }
      else rows.push({ key, value, repo: place })
    }
    chunk = []
  }
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^#\s*(\S+)\s*$/.exec(line)?.[1]
    const repo = heading && repos.find((name) => heading.toLowerCase().startsWith(`${name.toLowerCase()}/`))
    if (heading && repo) {
      flush()
      const path = heading.slice(repo.length + 1)
      place = path === '.env' ? repo : `${repo}#${path}`
    } else chunk.push(line)
  }
  flush()
  return rows
}

/** A value as a .env line keeps it: quoted when it has spaces, a # or a line break, or starts with a quote. */
const dotenvLine = (row: VarRow) => {
  const value = /[\s#]|^['"`]/.test(row.value) ? `"${row.value.replace(/"/g, '\\"').replace(/\n/g, '\\n')}"` : row.value
  return `${row.key.trim()}=${value}`
}

/** Which branch a repo's tasks start from: empty for its default branch. */
function BranchSelect({ repo, value, onChange }: { repo: string | null; value: string; onChange: (branch: string) => void }) {
  const branches = useRepoBranches(repo)
  const defaultBranch = branches.data?.defaultBranch ?? ''
  return (
    <ChipSelect
      label="Branch"
      variant="field"
      small
      mono
      icon={<IconBranch />}
      // '' is the default branch, which follows the repo if its default ever changes.
      value={value || defaultBranch}
      onChange={(branch) => onChange(branch === defaultBranch ? '' : branch)}
      placeholder={!repo ? 'Branch' : branches.isLoading ? 'Loading…' : branches.isError ? (value || 'Default') : 'Branch'}
      searchable={(branches.data?.branches.length ?? 0) > 6}
      menuWidth="w-72"
      options={(branches.data?.branches ?? (value ? [value] : [])).map((name) => ({
        value: name,
        label: name,
        hint: name === defaultBranch ? 'default' : undefined,
      }))}
    />
  )
}

/** Where a variable goes, as a path: "Shared", "furlo/.env", or "furlo/core/.env" for a file in it. */
const placeLabel = (key: string) => {
  if (!key) return 'Shared'
  const [repo = '', path = '.env'] = key.split('#')
  return `${repo.split('/')[1] ?? repo}/${path}`
}

/** Adds a folder of a repo ("core") to give scripts of its own, run inside it. "./" is the repo itself. */
function FolderDialog({
  open,
  repos,
  onClose,
  onCreate,
}: {
  open: boolean
  repos: string[]
  onClose: () => void
  onCreate: (key: string) => void
}) {
  const [repo, setRepo] = useState('')
  const [folder, setFolder] = useState('')
  const [wasOpen, setWasOpen] = useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setRepo(repos[0] ?? '')
      setFolder('')
    }
  }
  const clean = folder.trim().replace(/^\.\//, '').replace(/\/+$/, '')
  const segments = clean.split('/')
  const root = clean === '' || clean === '.'
  const valid =
    !!repo &&
    (root ||
      (/^[\w./-]+$/.test(clean) && segments[0] !== '.git' && !segments.some((part) => !part || part === '.' || part === '..')))
  const create = () => valid && onCreate(root ? repo : `${repo}#${clean}`)

  return (
    <Dialog
      open={open}
      onClose={onClose}
      width="sm"
      title="Add folder"
      description="Scripts of its own for a path in a repo, run inside it."
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!valid} onClick={create}>
            Add
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          create()
        }}
      >
        {repos.length > 1 && (
          <div>
            <p className="mb-1.5 text-[12.5px] font-medium text-fg-muted">Repository</p>
            <ChipSelect
              label="Repository"
              value={repo}
              onChange={setRepo}
              variant="field"
              menuWidth="w-72"
              options={repos.map((name) => ({ value: name, label: name }))}
            />
          </div>
        )}
        <div>
          <p className="mb-1.5 text-[12.5px] font-medium text-fg-muted">Path</p>
          <input
            autoFocus
            value={folder}
            onChange={(event) => setFolder(event.target.value)}
            placeholder="apps/web"
            spellCheck={false}
            aria-label="Path in the repo"
            className={fieldClass('md', 'font-mono text-[13px]')}
          />
          {folder.trim() && !valid ? (
            <p className="mt-1.5 text-[12px] text-danger">A path inside the repo, like core or apps/web.</p>
          ) : (
            <p className="mt-1.5 text-[12px] text-fg-subtle">From the repo’s root, like core or apps/web. Leave empty for the whole repo.</p>
          )}
        </div>
      </form>
    </Dialog>
  )
}

/** Makes an env file at a path in one of the repos ("core/.env"), for a monorepo's apps. */
function NewEnvFileDialog({
  open,
  repos,
  onClose,
  onCreate,
}: {
  open: boolean
  repos: string[]
  onClose: () => void
  onCreate: (key: string) => void
}) {
  const [repo, setRepo] = useState('')
  const [path, setPath] = useState('')
  const [wasOpen, setWasOpen] = useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setRepo(repos[0] ?? '')
      setPath('')
    }
  }
  const clean = path.trim().replace(/^\.\//, '')
  const segments = clean.split('/')
  const valid =
    !!repo && !!clean && /^[\w./-]+$/.test(clean) && segments[0] !== '.git' && !segments.some((part) => !part || part === '.' || part === '..')
  const create = () => valid && onCreate(clean === '.env' ? repo : `${repo}#${clean}`)

  return (
    <Dialog
      open={open}
      onClose={onClose}
      width="sm"
      title="New env file"
      description="A file inside a repo, for an app with its own variables. Written there in the sandbox, kept out of git."
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!valid} onClick={create}>
            Create
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          create()
        }}
      >
        <div>
          <p className="mb-1.5 text-[12.5px] font-medium text-fg-muted">Repository</p>
          <ChipSelect
            label="Repository"
            value={repo}
            onChange={setRepo}
            variant="field"
            menuWidth="w-72"
            options={repos.map((name) => ({ value: name, label: name }))}
          />
        </div>
        <div>
          <p className="mb-1.5 text-[12.5px] font-medium text-fg-muted">Path in it</p>
          <input
            autoFocus
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="core/.env"
            spellCheck={false}
            aria-label="Path of the env file in the repo"
            className={fieldClass('md', 'font-mono text-[13px]')}
          />
          {clean && !valid && <p className="mt-1.5 text-[12px] text-danger">A path inside the repo, like core/.env or site/.env.local.</p>}
        </div>
      </form>
    </Dialog>
  )
}

function ScriptRow({
  id,
  title,
  line,
  value,
  onChange,
  placeholder,
  rows = 4,
}: {
  id: string
  title: string
  line: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  rows?: number
}) {
  return (
    <div className="py-4">
      <label htmlFor={id} className="text-sm font-medium tracking-[-0.01em]">
        {title} <span className="font-normal text-fg-subtle">(optional)</span>
      </label>
      <p className="mt-0.5 text-[13px] leading-5 text-fg-muted">{line}</p>
      <textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        rows={rows}
        spellCheck={false}
        className={fieldClass('md', 'mt-3 h-auto w-full resize-y py-2.5 font-mono text-[12.5px] leading-5')}
      />
    </div>
  )
}

