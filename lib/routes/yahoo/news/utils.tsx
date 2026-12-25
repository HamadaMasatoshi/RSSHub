import { load } from 'cheerio';
import { renderToString } from 'hono/jsx/dom/server';

import { config } from '@/config';
import { renderYoutube } from '@/routes/youtube/utils';
import cache from '@/utils/cache';
import got from '@/utils/got';
import { parseDate } from '@/utils/time';

const regionConfig = {
    hk: {
        spaceId: '2143854493',
        lang: 'zh-Hant-HK',
        categoryMap: {
            business: { name: '財經', tags: ['yct:001000298', 'yct:001000123', 'yct:001000721'] },
            entertainment: { name: '娛樂', tags: ['yct:001000031'] },
            health: { name: '健康', tags: ['yct:001000395'] },
            'hong-kong': { name: '港聞', tags: ['yct:001000661'] },
            parenting: { name: '親子', tags: ['yct:001000267'] },
            sports: { name: '體育', tags: ['yct:001000001'] },
            supplement: { name: '副刊', tags: ['yct:001000560', 'yct:001000780', 'yct:001000931', 'yct:001001039', 'yct:001000374'] },
            world: { name: '兩岸國際', tags: ['yct:001000680'] },
        },
    },
    tw: {
        spaceId: '2144446726',
        lang: 'zh-Hant-TW',
        categoryMap: {
            entertainment: { name: '娛樂', tags: ['yct:001000031'] },
            finance: { name: '財經', tags: ['yct:001000298', 'yct:001000123'] },
            health: { name: '健康', tags: ['yct:001000395'] },
            lifestyle: { name: '生活', tags: ['ymedia:category=000000126', 'yct:001000560', 'yct:001000374', 'yct:001001117', 'yct:001000659', 'yct:001000616'] },
            politics: { name: '政治', tags: ['yct:001000661'] },
            society: { name: '社會地方', tags: ['ymedia:category=000000179', 'yct:001000798', 'yct:001000667'] },
            sports: { name: '運動', tags: ['yct:001000001'] },
            technology: { name: '科技', tags: ['yct:001000931', 'yct:001000742', 'ymedia:category=000000175'] },
            world: { name: '國際', tags: ['ymedia:category=000000030', 'ymedia:category=000000032'] },
        },
    },
};

const getArchive = async (region, limit, tags?: string[], providerId?) => {
    const { spaceId, lang } = regionConfig[region];
    const params = new URLSearchParams({
        count: limit,
        device: 'desktop',
        documentType: 'article,video',
        id: 'search',
        lang,
        namespace: 'news',
        region: region.toUpperCase(),
        site: 'news',
        start: '0',
        version: 'v1',
        imageSizes: '498x280,100x100',
        providerid: providerId ?? '',
        spaceId,
    });
    if (tags) {
        for (const tag of tags) {
            params.append('tag', tag);
        }
    }

    const { data: response } = await got(`https://tw-gw-news.media.yahoo.com/api/v1/gql/saved_query?${params.toString()}`);
    return response.data.stream.contents;
};

const getList = async (region, listId) => {
    const { data: response } = await got(`https://${region}.news.yahoo.com/_td-news/api/resource/StreamService;category=LISTID%3A${listId};useNCP=true`);
    return response;
};

const getProviderList = async (region) => {
    const stores = await getStores(region);
    return stores.providerList.map((provider) => ({
        title: provider.title,
        key: provider.key,
        link: new URL(`${provider.key}--所有類別/archive`, `https://${region}.news.yahoo.com`).href,
    }));
};

const findStoresObject = (node) => {
    if (!(node instanceof Object)) {
        return null;
    }
    if ('breakingNews' in node) {
        return node;
    }
    const streamLines = Object.values(node);
    for (const value of streamLines) {
        const found = findStoresObject(value);
        if (found) {
            return found;
        }
    }
    return null;
};

const getStores = (region) =>
    cache.tryGet(`yahoo:${region}:stores`, async () => {
        const { data: response } = await got(`https://${region}.news.yahoo.com/archive`);
        const $ = load(response);

        const script = $('script:contains("pageBenjiConfig")').text();
        const rscText = script.match(/self\.__next_f\.push\(\[1,(".*")\]\)/)?.[1] ?? '""';
        const row = JSON.parse(rscText)
            .split('\n')
            .find((line) => line.includes('"breakingNews"'));
        const rscData = row && JSON.parse(row.slice(row.indexOf(':') + 1));
        const stores = findStoresObject(rscData);
        if (!stores) {
            throw new Error(`Unable to locate stores data for region ${region}`);
        }

        return stores;
    });

const parseList = (region, response) =>
    response.map((item) => ({
        title: item.title,
        link: item.canonicalUrl ? item.canonicalUrl.url : item.url.startsWith('http') ? item.url : new URL(item.url, `https://${region}.news.yahoo.com`).href,
        description: item.summary,
        pubDate: item.published_at ? parseDate(item.published_at, 'X') : item.pubDate ? parseDate(item.pubDate) : undefined,
        author: item.provider_name ?? item.provider?.displayName ?? item.publisher,
    }));

function getYoutubeVideoId(value: string | undefined) {
    if (!value || !URL.canParse(value)) {
        return;
    }
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) {
        return;
    }
    const videoId = ['youtu.be', 'www.youtu.be'].includes(url.hostname)
        ? url.pathname.split('/', 2)[1]
        : ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(url.hostname)
          ? url.pathname === '/watch'
              ? url.searchParams.get('v')
              : url.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1]
          : undefined;
    return videoId && /^[\w-]{11}$/.test(videoId) ? videoId : undefined;
}

async function fetchItem(link: string, title?: string) {
    const { data: response } = await got(link, {
        headers: {
            'User-Agent': config.trueUA,
        },
    });
    const $ = load(response);
    const ldJson = JSON.parse($('script[type="application/ld+json"]:contains(\'"@type":"NewsArticle"\')').text() || '{}');
    const author = ldJson.author?.name;
    const body = $('.atoms').length ? $('.atoms') : $('.article-detail').length ? $('.article-detail') : $('.bodyItems-wrapper');

    body.find('noscript, .recommendation-contents, .text-gandalf, [id^="sda-inbody-"], [data-testid="inarticle-ad"]').remove();
    // remove padding
    body.find('.caas-figure-with-pb, .caas-img-container').each((_, ele) => {
        const $ele = $(ele);
        $ele.removeAttr('style');
    });

    body.find('img').each((_, ele) => {
        const $ele = $(ele);
        let dataSrc = $ele.attr('data-src');
        if (dataSrc) {
            const match = dataSrc.match(/.*--\/.*--\/(.*)/);
            if (match?.[1]) {
                dataSrc = match[1];
            }
            $ele.attr('src', dataSrc);
            $ele.removeAttr('data-src');
        }
        $ele.attr('referrerpolicy', 'no-referrer');
    });
    // fix blockquote iframe
    body.find('.caas-iframe').each((_, ele) => {
        const $ele = $(ele);
        if ($ele.data('type') !== 'youtube') {
            return;
        }

        const videoId = getYoutubeVideoId($ele.find('blockquote').attr('data-src'));
        if (!videoId) {
            return;
        }
        $ele.replaceWith(renderYoutube(true, videoId));
    });

    const descriptionHtml = body
        .toArray()
        .map((ele) => $(ele).html())
        .join('');

    // 提取新版头图容器（.cover-wrap 或 figure[data-testid="article-figure-image"]）
    const leadFigure = $('.cover-wrap figure, figure[data-testid="article-figure-image"].cover').first();
    let heroImgSrc =
        leadFigure.find('img').attr('src') ||
        leadFigure.find('img').attr('data-src') ||
        (Array.isArray(ldJson.image) ? ldJson.image[0]?.url || ldJson.image[0] : ldJson.image?.url || ldJson.image) ||
        $('meta[property="og:image"]').attr('content');

    // 清理 Yahoo CDN 代理链接（兼容新版 mysterio URL 编码路径与旧版 --/ 路径）
    if (heroImgSrc) {
        if (heroImgSrc.includes('/https%3A%2F%2F') || heroImgSrc.includes('/http%3A%2F%2F')) {
            const encodedUrl = heroImgSrc.match(/\/(https?%3A%2F%2F.*)/)?.[1];
            if (encodedUrl) {
                heroImgSrc = decodeURIComponent(encodedUrl);
            }
        } else {
            const match = heroImgSrc.match(/.*--\/.*--\/(.*)/);
            if (match?.[1]) {
                heroImgSrc = match[1];
            }
        }
    }

    // 过滤掉无头图文章回退到的 Yahoo 默认 Logo 占位图
    if (heroImgSrc?.includes('yahoo_default_logo')) {
        heroImgSrc = undefined;
    }

    // 提取图片说明并拼接到正文开头
    const heroCaption = leadFigure.find('figcaption').text().replace(/\s+/g, ' ').trim();
    const heroHtml =
        heroImgSrc && !descriptionHtml.includes(heroImgSrc)
            ? renderToString(
                  <figure>
                      <img src={heroImgSrc} alt={title} referrerpolicy="no-referrer" />
                      {heroCaption && <figcaption>{heroCaption}</figcaption>}
                  </figure>
              )
            : '';

    return {
        description: heroHtml + descriptionHtml,
        author,
        category: ldJson.articleSection ? [ldJson.articleSection, ...(ldJson.keywords ?? [])] : ldJson.keywords,
        pubDate: ldJson.datePublished ? parseDate(ldJson.datePublished) : undefined,
        updated: ldJson.dateModified ? parseDate(ldJson.dateModified) : undefined,
    };
}

const parseItem = async (item) => {
    const details = await cache.tryGet(`yahoo:news:article:v6:${item.link}`, () => fetchItem(item.link, item.title));
    return {
        ...item,
        description: details.description,
        author: details.author ?? item.author,
        category: details.category,
        pubDate: details.pubDate ?? item.pubDate,
        updated: details.updated ?? item.updated,
    };
};

export { getArchive, getList, getProviderList, parseItem, parseList, regionConfig };