import { notFound } from 'next/navigation';
import { EventDetail } from '../../../../components/EventDetail';
import { AGOR_EVENTS, eventEndsAt, getEvent } from '../../../../lib/events';
import { getCanonicalUrl, getSocialImage } from '../../../../lib/siteMetadata';

// One page per entry in lib/events.ts. It lives in the (docs) group for the
// shared navbar and footer; the static `events` segment wins over the
// `[...mdxPath]` catchall for /events/<slug>, while /events itself has no page
// here and still resolves to content/events.mdx through the catchall.

// Static export: only the registry's slugs exist.
export const dynamicParams = false;

export function generateStaticParams() {
  return AGOR_EVENTS.map((event) => ({ slug: event.slug }));
}

type PageProps = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata(props: PageProps) {
  const { slug } = await props.params;
  const event = getEvent(slug);
  if (!event) return {};

  const title = `${event.title} – agor`;
  const description = event.shortDescription;
  const url = getCanonicalUrl(`/events/${event.slug}`);
  const image = getSocialImage({});

  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: 'website',
      siteName: 'Agor',
      title,
      description,
      url,
      images: [image],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [image],
    },
  };
}

export default async function EventPage(props: PageProps) {
  const { slug } = await props.params;
  const event = getEvent(slug);
  if (!event) notFound();

  const url = getCanonicalUrl(`/events/${event.slug}`);
  // schema.org Event, so search engines can show the date and that it's online.
  const eventSchema = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: event.title,
    description: event.shortDescription,
    startDate: event.startsAt,
    endDate: eventEndsAt(event).toISOString(),
    eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
    eventStatus: 'https://schema.org/EventScheduled',
    location: { '@type': 'VirtualLocation', url },
    image: getSocialImage({}),
    url,
    organizer: { '@type': 'Organization', name: 'Preset Inc.', url: 'https://preset.io' },
    ...(event.speakers?.length
      ? { performer: event.speakers.map((s) => ({ '@type': 'Person', name: s.name })) }
      : {}),
  };

  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD built from the static event registry, not user input.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(eventSchema) }}
      />
      <EventDetail event={event} />
    </>
  );
}
