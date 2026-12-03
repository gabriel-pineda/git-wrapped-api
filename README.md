# Git Wrapped API

Git Wrapped is the API that powers [git-wrapped.com](https://git-wrapped.com) (Github Wrapped), a service that generates beautiful visualizations of your GitHub activity.

![Git Wrapped Example](https://git-wrapped.com/images/git-wrapped-gabriel-pineda.png)

## 🚀 Quick Start

### Prerequisites

1. Node.js and npm/yarn
2. GitHub Personal Access Token (Classic)
   - [How to create a GitHub Personal Access Token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-personal-access-token-classic)
   - Required permissions: `public_repo`, `read:user`

### Environment Setup

Create a `.env.local` file in the root directory with:

```bash
GITHUB_TOKEN=ghp_<your_token_here>
```

### Installation

```bash
# Using yarn
yarn install

# Using npm
npm install
```

### Development

Run the development server:

```bash
# Using yarn
yarn dev

# Using npm
npm run dev
```

The application will be available at [http://localhost:3000](http://localhost:3000).

## 📡 API

```
GET /api/stats?username=<github-username>&year=<year>
```

- `year` is optional. The default is the current year. Every number in the answer is for that year only (for the current year, up to today).
- `languages` are all languages of your public commits in that year, largest first, as `{ name, size }` where `size` is the share of your commits in percent. Every public repository you committed to counts, including ones owned by organisations or other people, weighted by your commits there rather than by repository size. The languages of each repository and month come from the files you changed in a sample of your commits, so a repository that moved to another language during the year counts the language of the time.
- `topLanguages` are the names of the first 3 `languages`.
- With fewer than 3 public commits in the year, both fall back to the main language of your repositories.
- Private repositories are left out by default. To count them, send your own GitHub token (with the `repo` scope, or a fine-grained token with read access to the repositories) as `Authorization: Bearer <token>` and add `includePrivate=true`. This only works for the token's own account, and the answer is sent with `Cache-Control: private, no-store`. Repository names are never returned, only language shares. Organisations that restrict OAuth apps or tokens may still hide some repositories.
- `LANGUAGE_SAMPLE_BUDGET` (optional, default 200) is the most commits whose changed files are fetched per request (one REST call each). Lower it to save rate limit; 0 uses each repository's current language composition only.

## 🛠 Technical Stack

- Next.js 13
- TypeScript
- Main API file: `api/stats.ts`

## 🤝 Contributing

We welcome contributions from the community! Here's how you can help:

1. **Open an Issue**

   - Found a bug? Have a feature request? Open an issue describing what you'd like to change.

2. **Submit a Pull Request**
   - Fork the repository
   - Create a new branch for your feature
   - Make your changes
   - Submit a PR with:
     - Clear description of the changes
     - Link to the related issue
     - Sample result/screenshot if applicable
   - Wait for review

## 📝 License

The code in this repository is licensed under the MIT License.

---

<details>
<summary>Additional Next.js Resources</summary>

- [Next.js Documentation](https://nextjs.org/docs)
- [Learn Next.js](https://nextjs.org/learn)
- [Next.js GitHub Repository](https://github.com/vercel/next.js/)
- [Next.js Deployment Documentation](https://nextjs.org/docs/deployment)

</details>
