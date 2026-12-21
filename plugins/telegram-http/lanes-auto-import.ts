// Disposable worker. Publication and source retirement belong to the parent.
import { buildSnapshot } from './lanes-store.ts'

if (import.meta.main) {
  const [input,tmp,now] = process.argv.slice(2)
  if (!input || !tmp || !/\.import-[0-9a-f-]{36}$/.test(tmp) || !Number.isFinite(Number(now))) throw Error('invalid import arguments')
  console.log(JSON.stringify(buildSnapshot(input,tmp,false,Number(now))))
}
