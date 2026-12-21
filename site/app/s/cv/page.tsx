import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

const built = [
  {
    title: "Pretraining data mix at Krea",
    items: [
      <>
        I built the <span className="font-semibold">data mix</span> for Krea's next model. To choose it, I trained small
        diffusion models to measure how different mixes affected the model's capabilities.
      </>,
      <>
        I built the <span className="font-semibold">captioner</span> that generates the image–text pairs for the model's
        first pretraining stages.
      </>,
      <>
        We scaled the data pipeline from 3B images to <span className="font-semibold">27B+</span>.
      </>,
    ],
  },
  {
    title: "Scraping and crawling Agent",
    items: [
      <>
        We had to scrape all products from thousands of e-commerce sites that were either custom-built or built on
        off-the-shelf platforms. I solved it with a <span className="font-semibold">computer-use based agent</span> that
        saved the navigation/scraping selectors as it discovered the site.
      </>,
      "I did the same at Krea, but at waaaaaaay higher scale.",
    ],
  },
  {
    title: "Agent-based product recommendations",
    items: [
      "We had millions of products and it made no sense to show the same products to a 20yo college undergrad man and a 35yo yoga mom. I built an agent that sees every movement you make in the app and builds hypotheses on what you might want to see next. Then it matches that natural language with products.",
    ],
  },
  {
    title: "Web and mobile platforms",
    items: [
      <>
        Designed and coded the mobile React Native app and the full{" "}
        <a
          href="https://melian.com"
          target="_blank"
          rel="noopener noreferrer"
          className="font-semibold md:hover:text-primary-dark transition-colors"
        >
          web app
        </a>{" "}
        (built in Next.js) that displayed these recommendations and millions of products in an intuitive, fast way.
      </>,
    ],
  },
];

const press = [
  {
    outlet: "Forbes",
    url: "https://www.forbesargentina.com/negocios/de-rios-silicon-valley-tienen-20-anos-rechazaron-100-veces-consiguieron-us-27-millones-n73939",
  },
  {
    outlet: "Bloomberg",
    url: "https://www.bloomberglinea.com/latinoamerica/argentina/startup-argentina-de-inteligencia-artificial-levanta-us2m-en-ronda-liderada-por-fondo-mexicano/",
  },
  {
    outlet: "Infobae",
    url: "https://www.infobae.com/economia/2025/04/20/generacion-colapinto-la-historia-de-los-emprendedores-sub-20-que-consiguieron-casi-usd-3-millones-y-quieren-triunfar-en-eeuu/",
  },
  {
    outlet: "La Nación",
    url: "https://www.lanacion.com.ar/economia/negocios/tres-jovenes-argentinos-que-usan-la-ia-para-cambiar-sus-industrias-nid12112025/",
  },
  {
    outlet: "El Cronista",
    url: "https://www.cronista.com/apertura/emprendedoress/emprender-a-los-20-anos-tres-amigos-crearon-una-app-que-sedujo-a-inversores-globales/",
  },
];

function Bullets({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="flex flex-col gap-3">
      {items.map((item, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static list
        <li key={i} className="flex gap-3">
          <span className="text-(--muted) shrink-0">—</span>
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

export default function CV() {
  return (
    <main className="flex flex-col gap-12">
      <section className="flex flex-col gap-6">
        <div className="flex gap-4">
          <div className="relative w-40 aspect-[4/3] overflow-hidden">
            <Image
              src="/images/mateo.png"
              alt="Mateo Fowler"
              width={1024}
              height={768}
              className="h-full w-full object-cover"
              priority
            />
          </div>
          <div className="relative w-40 aspect-[4/3] overflow-hidden">
            <Image
              src="/images/me-bald.png"
              alt="Mateo Fowler, bald"
              width={2364}
              height={1778}
              className="h-full w-full object-cover"
              priority
            />
          </div>
        </div>
      </section>

      <p className="font-semibold">Professional Summary</p>
      <section className="flex flex-col gap-8">
        <div className="flex flex-col gap-3">
          <p>
            I was the co-founder and CTO of <span className="font-semibold">Melian</span>, an AI-powered shopping
            platform.
          </p>
          <Bullets
            items={[
              <>
                We raised <span className="font-semibold">US$2.7M</span>.
              </>,
              <>
                We made it to <span className="font-semibold">300,000 MAU</span>.
              </>,
              "I started the company when I was 17 and quit at 21.",
              "I left because I got AGI-pilled.",
            ]}
          />
        </div>

        <div className="flex flex-col gap-3">
          <p>
            I wanted to learn how to do ML research, so I joined{" "}
            <a
              href="https://www.krea.ai"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold md:hover:text-primary-dark transition-colors"
            >
              Krea.ai
            </a>{" "}
            as a research engineer.
          </p>
          <Bullets
            items={[
              "I worked on data for training their foundation model.",
              "Both for pretraining and for editing capabilities.",
            ]}
          />
        </div>

        <div className="flex flex-col gap-3">
          <p className="font-semibold">
            In September, my timelines got shorter and I decided to start transitioning full-time into AI safety.
          </p>
          <Bullets
            items={[
              <>
                I've been working on <span className="font-semibold">multi-agent control</span>, under the guidance of
                Carlos Giudice (Redwood contractor) and with help from Tyler Tracy (Redwood).
              </>,
              "We do threat modelling on what happens when AI systems have hidden channels of communication.",
              "We want to scale this to other capabilities that will emerge during the intelligence explosion.",
              "I haven't left Krea yet because of visa reasons, but I'll make the jump soon.",
            ]}
          />
        </div>
      </section>

      <p className="font-semibold">Technical achievements</p>
      <section className="flex flex-col gap-8">
        {built.map((group) => (
          <div key={group.title} className="flex flex-col gap-3">
            <p className="font-semibold text-(--muted)">{group.title}</p>
            <ul className="flex flex-col gap-3">
              {group.items.map((item, i) => (
                <li key={i} className="flex gap-3">
                  <span className="text-(--muted) shrink-0">—</span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-2">
        <p className="font-semibold">Press</p>
        <div className="flex flex-col gap-2">
          {press.map((item) => (
            <a
              key={item.url}
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-between gap-4"
            >
              <span className="md:hover:text-primary-dark transition-colors">{item.outlet}</span>
              <span className="text-sm text-(--muted)">→</span>
            </a>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <p className="font-semibold">Get in touch</p>
        <a href="mailto:m@mateofowler.com" className="md:hover:text-primary-dark transition-colors">
          m@mateofowler.com
        </a>
        <Link href="/" className="text-sm text-(--muted) md:hover:text-(--fg) transition-colors">
          ← back home
        </Link>
      </section>
    </main>
  );
}
