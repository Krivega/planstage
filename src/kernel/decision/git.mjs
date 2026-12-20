import { text, validTime } from './common.mjs'
import { branch as shortBranch } from '../../core/strategy.js'

const gitId = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
const prefix = 'refs/heads/'
const shortName = name => name.startsWith(prefix) ? name.slice(prefix.length) : name
const branch = value => text(value) && shortBranch(shortName(value))
export const branchRef = name => prefix + shortName(name)
const safePath = path => text(path) && !/[\0\\]/.test(path) && path.split('/').every(p => p && p !== '.' && p !== '..')

// Ссылку и персональную ответственность предоставляет доверенная сторона.
// Git проверяет только историю и состав дерева. Никакой авторизации через git author.
export async function localGitEvidence({ git, link, now }) {
  const { id, target, paths } = link
  if (typeof git !== 'function' || !gitId(id) || !validTime(now) || !branch(target) ||
      link.epicMerge === 'git' && (!branch(link.finalTarget) || branchRef(target) === branchRef(link.finalTarget) || link.epic !== target) ||
      !Array.isArray(paths) || !paths.length || !paths.every(safePath)) throw Error('GIT_EVIDENCE')
  const result = { ...link, source: 'git', input: id, observedAt: now }
  // Поле из ссылки не доказывает продвижение, а Git не удостоверяет MR.
  delete result.epicIntegrated
  const head = name => git('show-ref', '--verify', '--hash', branchRef(name))
  try {
    const output = await head(target)
    if (!gitId(output)) throw Error('GIT_EVIDENCE')
    const ancestor = await git('merge-base', id, output)
    const changed = await git('diff-tree', '--root', '-r', '-z', '--no-renames', '--no-commit-id', '--name-only', id)
    const touched = new Set(changed.split('\0'))
    const tree = async revision => git('--literal-pathspecs', 'ls-tree', '-r', '-z', revision, '--', ...paths)
    let preserved = paths.every(path => touched.has(path)) && await tree(id) === await tree(output)
    if (link.epicMerge === 'git') {
      const final = await head(link.finalTarget)
      if (!gitId(final)) throw Error('GIT_EVIDENCE')
      result.epicIntegrated = await git('merge-base', output, final) === output
      preserved = preserved && await tree(output) === await tree(final)
    }
    return { ...result, output, integrated: ancestor === id, ...(link.kind==='delivery' && {reachable:ancestor===id}), preserved, complete: true }
  } catch {
    return { ...result, unavailable: true }
  }
}

// Вершина повторной проверки Git может уже содержать отдельный архив.
export function sharesArchiveCommit(proof,publication) {
  return Boolean(publication.merge && (proof.input===publication.merge ||
    proof.source!=='git' && proof.output===publication.merge))
}

// input — исходный коммит, output — редакция проверки. Для старого
// output требуется отдельное подтверждение сохранности на новой вершине.
export function checkDeliveryHead(rule,row,head,need) {
  const manual=row.source==='manual'
  if (!manual) {
    need(gitId(row.input)||undefined,'DELIVERY_COMMIT')
    need(gitId(row.output)||undefined,'DELIVERY_OUTPUT')
    if (row.source==='git') need(row.input==null || row.id==null?undefined:row.input===row.id,'DELIVERY_COMMIT')
    need(row.integrated,'DELIVERY_INTEGRATION')
    need(row.reachable,'DELIVERY_REACHABILITY')
    if (['squash','rebase'].includes(row.method)) need(row.contentVerified,'DELIVERY_CONTENT')
  }
  const pipeline=rule.workflow?.requireSuccessfulCI
  const names=new Set(rule.jobs)
  if (manual) {
    if (pipeline || names.size) need(false,'MANUAL_CI')
    return
  }
  need(row.preserved,'DELIVERY_PRESERVATION')
  need(gitId(head) && gitId(row.output)?row.output===head || row.preservedAt===head:undefined,'DELIVERY_HEAD')
  // Сохранность проверяется на цели, CI — на исходном коммите поставки.
  // Успех конвейера и конкретных заданий подтверждаются независимо.
  function check(report,code,id) {
    if (!report || !gitId(report.revision) || report.complete===false || report.unavailable) need(undefined,code+'_UNKNOWN',id)
    if (report?.revoked || report?.stale || report?.replaced || report?.superseded || report?.cancelled || report?.passed===false ||
        gitId(row.input) && gitId(report?.revision) && report.revision!==row.input ||
        (report?.source==='ci'?['target','project']:['source','server','target','project']).some(k=>report?.[k]!=null && report[k]!==row[k]))
      need(false,code+'_REQUIRED',id)
    else if (report?.passed!==true) need(undefined,code+'_UNKNOWN',id)
  }
  if (pipeline) {
    if (row.pipeline?.complete!==true) need(undefined,'PIPELINE_UNKNOWN')
    check(row.pipeline,'PIPELINE')
  }
  if (!names.size) return
  const jobs=Array.isArray(row.jobs)?row.jobs.filter(job=>job?.superseded!==true):[]
  const complete=Array.isArray(row.jobs) && row.jobsComplete===true &&
    jobs.every(job=>text(job?.name) && gitId(job.revision))
  if (!complete) need(undefined,'JOB_UNKNOWN')
  for (const name of names) {
    const matches=jobs.filter(job=>job?.name===name)
    if (!matches.length && complete) need(false,'JOB_REQUIRED',name)
    if (matches.length>1) need(undefined,'JOB_UNKNOWN',name)
    for (const job of matches) check(job,'JOB',name)
  }
}
