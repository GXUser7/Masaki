import type { Shortcut } from '../../../shared/types'
import { shapeCycle } from './shapes'
import { tileKeys } from './reorder'

const normFolder = (folder?: string): string | undefined => {
  const s = folder?.trim()
  return s ? s : undefined
}

export function favoriteGroups(items: Shortcut[]): { key: string; folder?: string; entries: { item: Shortcut; index: number }[] }[] {
  const groups: ReturnType<typeof favoriteGroups> = []
  const keys = tileKeys(items)
  items.forEach((item, index) => {
    const folder = normFolder(item.folder)
    let group = folder ? groups.find((g) => g.folder === folder) : undefined
    if (!group) {
      group = { key: folder ? 'folder:' + folder : keys[index], folder, entries: [] }
      groups.push(group)
    }
    group.entries.push({ item, index })
  })
  return groups
}

/** Двигаем целиком выбранную папку; формы отдельных закладок остаются прежними. */
export function moveFavoriteGroup(items: Shortcut[], from: number, to: number): Shortcut[] {
  const groups = favoriteGroups(items)
  const [group] = groups.splice(from, 1)
  if (!group) return items
  groups.splice(to, 0, group)
  return groups.flatMap((g) => g.entries.map(({ item, index }) => ({ ...item, shape: item.shape ?? shapeCycle[index % shapeCycle.length] })))
}

/** Список уникальных названий групп в порядке первого появления. */
export function folderNames(items: Shortcut[]): string[] {
  const names: string[] = []
  for (const item of items) {
    const name = normFolder(item.folder)
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

/** Следующее свободное имя вида «Группа N». */
export function nextFolderName(items: Shortcut[], base = 'Группа'): string {
  const used = new Set(folderNames(items))
  let n = 1
  while (used.has(`${base} ${n}`)) n++
  return `${base} ${n}`
}

/** Назначить закладке папку или убрать её из папки (если folder пустой/undefined). */
export function assignFavoriteFolder(items: Shortcut[], index: number, folder?: string): Shortcut[] {
  const name = normFolder(folder)
  return items.map((it, j) => {
    if (j !== index) return it
    const { folder: _was, ...rest } = it
    return name ? { ...rest, folder: name } : rest
  })
}

/** Переименовать папку на всех её закладках; пустое или совпадающее имя ничего не меняет. */
export function renameFavoriteFolder(items: Shortcut[], oldName: string, newName: string): Shortcut[] {
  const prev = normFolder(oldName)
  const next = normFolder(newName)
  if (!prev || !next || next === prev) return items
  return items.map((it) => (normFolder(it.folder) === prev ? { ...it, folder: next } : it))
}

/** Расформировать группу: оставить все закладки в избранном без поля folder. */
export function ungroupFavoriteFolder(items: Shortcut[], name: string): Shortcut[] {
  const target = normFolder(name)
  if (!target) return items
  return items.map((it) => {
    if (normFolder(it.folder) !== target) return it
    const { folder: _was, ...rest } = it
    return rest
  })
}

/** Удалить группу вместе со всеми её закладками из избранного. */
export function deleteFavoriteFolder(items: Shortcut[], name: string): Shortcut[] {
  const target = normFolder(name)
  if (!target) return items
  return items.filter((it) => normFolder(it.folder) !== target)
}
