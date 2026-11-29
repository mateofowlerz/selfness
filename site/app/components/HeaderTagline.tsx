"use client";

import { usePathname } from "next/navigation";

export default function HeaderTagline() {
  const pathname = usePathname();
  if (pathname === "/s/cv") return null;

  return (
    <div className="text-base text-(--muted) leading-tight">
      Making AI great for creatives at{" "}
      <a
        href="https://www.krea.ai"
        target="_blank"
        rel="noopener noreferrer"
        className="backlink md:hover:text-primary-dark transition-colors"
      >
        Krea
      </a>
    </div>
  );
}
