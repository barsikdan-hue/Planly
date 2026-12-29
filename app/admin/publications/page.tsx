import { AdminPublications } from '../../../components/planner/admin-operations';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: {searchParams:Promise<{filter?:string|string[]}>}) {
  const filter=(await searchParams).filter;
  return <AdminPublications initialFilter={filter==='attention'||filter==='queue'?filter:'all'}/>;
}