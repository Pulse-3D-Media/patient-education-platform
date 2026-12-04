/**
 * A printable page shows nothing while it is being read, rather than the
 * admin pages' grey blocks (app/admin/loading.tsx): it is meant for paper
 * and has no frame (AdminChrome leaves it out).
 */
export default function PrintableLoading() {
  return null;
}
