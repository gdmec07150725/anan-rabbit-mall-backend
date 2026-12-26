import {BadRequestException} from '@nestjs/common';
import type {Pool, PoolClient} from 'pg';

const maxPgInt = 2147483647;

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('请求数据必须是对象');
  }
  return value as Record<string, unknown>;
}

export function textField(value: unknown, field: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new BadRequestException(field + ' 必须是文本');
  }
  const trimmed = value.trim();
  if ((!allowEmpty && !trimmed) || trimmed.length > maxLength) {
    throw new BadRequestException(field + ' 的长度不合法');
  }
  return trimmed;
}

export function integerField(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > maxPgInt) {
    throw new BadRequestException(field + ' 必须是范围内的整数');
  }
  return value;
}

export function booleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new BadRequestException(field + ' 必须是布尔值');
  return value;
}

export function parseId(value: unknown, field = '编号'): number {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,9}$/.test(value)) {
    throw new BadRequestException(field + ' 不合法');
  }
  return integerField(Number(value), field, 1);
}

export function databaseError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}

export async function inTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const output = await run(client);
    await client.query('COMMIT');
    return output;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
