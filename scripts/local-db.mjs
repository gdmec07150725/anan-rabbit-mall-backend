import EmbeddedPostgres from 'embedded-postgres';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

export async function startLocalDatabase({directory, port, password}) {
  const server = new EmbeddedPostgres({
    databaseDir: directory, user: 'postgres', password, port, persistent: true,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories='],
    onLog() {}
  });
  if (!existsSync(join(directory, 'PG_VERSION'))) await server.initialise();
  await server.start();
  return server;
}
