/** @type {import('next').NextConfig} */
const nextConfig = {
  basePath: '/hn-daily',
  rewrites: () => [
    {
      source: '/blog.xml',
      destination: '/rss.xml',
    },
  ],
}

export default nextConfig
