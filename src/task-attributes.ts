import type { Cell, Row } from './av'
import type { TaskFields } from './av-schema'

export interface TaskDate {
  timestamp: number
  hasTime: boolean
  end?: number
}
export interface TaskAttributes {
  importance?: '高' | '中' | '低'
  scheduled?: TaskDate
  due?: TaskDate
  duration?: number
}

export function readTaskAttributes(row: Row, fields: TaskFields): TaskAttributes {
  const selected = row.cells.get(fields.importance)?.mSelect?.[0]?.content
  const importance = selected === '高' || selected === '中' || selected === '低' ? selected : undefined
  const readDate = (key: string): TaskDate | undefined => {
    const date = row.cells.get(key)?.date
    if (!date?.isNotEmpty || !Number.isFinite(date.content)) return undefined
    return { timestamp: date.content, hasTime: !date.isNotTime, ...(date.hasEndDate && date.isNotEmpty2 && Number.isFinite(date.content2) ? { end: date.content2 } : {}) }
  }
  const number = row.cells.get(fields.duration)?.number
  return { importance, scheduled: readDate(fields.scheduled), due: readDate(fields.due),
    duration: number?.isNotEmpty && Number.isFinite(number.content) && number.content >= 0 ? number.content : undefined }
}

export function attributeCell(field: keyof TaskAttributes, value: TaskAttributes[keyof TaskAttributes]): Cell {
  if (field === 'importance') {
    if (value === undefined) return { type: 'select', mSelect: [] }
    const colors = { 高: '6', 中: '3', 低: '1' } as const
    if (typeof value !== 'string' || !(value in colors)) throw new Error('重要性无效。')
    return { type: 'select', mSelect: [{ content: value, color: colors[value as keyof typeof colors] }] }
  }
  if (field === 'duration') {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) throw new Error('预计耗时必须是非负分钟数。')
    return { type: 'number', number: { content: value ?? 0 as number, isNotEmpty: value !== undefined } }
  }
  if (value !== undefined && (typeof value !== 'object' || !Number.isFinite(value.timestamp) ||
    (value.end !== undefined && (!Number.isFinite(value.end) || value.end < value.timestamp)))) throw new Error('日期无效。')
  const date = value as TaskDate | undefined
  return { type: 'date', date: { content: date?.timestamp ?? 0, isNotEmpty: !!date, isNotTime: !date?.hasTime,
    hasEndDate: date?.end !== undefined, content2: date?.end ?? 0, isNotEmpty2: date?.end !== undefined } }
}
