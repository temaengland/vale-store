import { isShopOnline } from "@/lib/data";

// Update 190: shown on every page while the database is unreachable
// (the catalogue is then shown from the saved copy and checkout is paused).
export default async function OfflineBanner() {
  if (await isShopOnline()) return null;
  return (
    <div className="bg-amber-100 text-amber-900 text-sm text-center px-4 py-2">
      Online checkout is paused for a short while. To buy an item, message us on{" "}
      <a className="underline" href="https://wa.me/447918527790">WhatsApp 07918 527790</a> or email{" "}
      <a className="underline" href="mailto:charmchaseuk@gmail.com">charmchaseuk@gmail.com</a>.
    </div>
  );
}
