# Push (one step, needs a token with Contents: write on Moneyinvest700/ai-kapoor)
cd /root/ai-kapoor
git remote remove origin 2>/dev/null
git remote add origin https://github.com/Moneyinvest700/ai-kapoor.git
git -c credential.helper= push "https://x-access-token:<TOKEN>@github.com/Moneyinvest700/ai-kapoor.git" HEAD:main
# .env hatana (agar remote me pehle se hai):
# git rm --cached .env && git commit -m "chore: drop committed .env" && push again
