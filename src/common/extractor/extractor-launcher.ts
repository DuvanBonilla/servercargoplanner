import { Logger } from '@nestjs/common';
import { ChildProcess, spawn, spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';

const logger = new Logger('Extractor');
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];
const READY_TIMEOUT_MS = 30_000;

let child: ChildProcess | null = null;

const isHealthy = async (url: string): Promise<boolean> => {
  try {
    const response = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
};

const stop = () => {
  const running = child;
  child = null;
  if (!running?.pid || running.exitCode !== null) return;
  // En Windows el python.exe del venv es un lanzador que abre otro python: hay que cerrar el árbol
  // completo o uvicorn queda huérfano ocupando el puerto. Síncrono porque también corre en 'exit'.
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(running.pid), '/T', '/F'], {
      windowsHide: true,
    });
  } else {
    running.kill();
  }
};

/**
 * Inicia el lector de certificados (FastAPI en extractor/) junto con Nest.
 * - Solo si EXTRACTOR_URL apunta a esta máquina y EXTRACTOR_AUTOSTART no es "false".
 * - Si ya hay uno respondiendo en ese puerto (otra terminal, servicio del sistema) lo reutiliza.
 * - Se detiene cuando Nest termina (incluido cada reinicio de start:dev).
 * No bloquea el arranque: si falla, Nest sigue y la lectura responde 503 como antes.
 */
export async function startExtractor(): Promise<void> {
  if (process.env.EXTRACTOR_AUTOSTART === 'false') return;

  const url = new URL(process.env.EXTRACTOR_URL ?? 'http://127.0.0.1:8001');
  if (!LOCAL_HOSTS.includes(url.hostname)) return;
  const base = url.origin;

  if (await isHealthy(base)) {
    logger.log(`Ya está corriendo en ${base}; se reutiliza`);
    return;
  }

  const dir = join(process.cwd(), 'extractor');
  const python =
    process.platform === 'win32'
      ? join(dir, '.venv', 'Scripts', 'python.exe')
      : join(dir, '.venv', 'bin', 'python');
  if (!existsSync(python)) {
    logger.warn(
      `No se encontró ${python}; crea el entorno (ver extractor/README.md). La lectura de certificados no estará disponible`,
    );
    return;
  }

  const host =
    url.hostname === 'localhost'
      ? '127.0.0.1'
      : url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port || '8001';
  child = spawn(
    python,
    ['-m', 'uvicorn', 'app.main:app', '--host', host, '--port', port],
    {
      cwd: dir,
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
      windowsHide: true,
    },
  );

  const print = (data: Buffer) => {
    for (const line of data.toString().split(/\r?\n/))
      if (line.trim()) logger.log(line.trim());
  };
  child.stdout?.on('data', print);
  child.stderr?.on('data', print); // uvicorn escribe sus logs normales por stderr
  child.on('error', (error) =>
    logger.error(`No se pudo iniciar: ${error.message}`),
  );
  child.on('exit', (code, signal) => {
    if (child)
      logger.warn(`Se detuvo (code=${code ?? '-'} signal=${signal ?? '-'})`);
    child = null;
  });

  // Nest (enableShutdownHooks) se encarga de salir en SIGINT/SIGTERM; aquí solo se apaga el lector
  process.once('exit', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (child && Date.now() < deadline) {
    if (await isHealthy(base)) {
      logger.log(`Listo en ${base}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (child)
    logger.warn(
      `No respondió en ${READY_TIMEOUT_MS / 1000}s; revisa los logs de arriba`,
    );
}
