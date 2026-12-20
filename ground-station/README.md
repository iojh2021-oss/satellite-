# ground-station

لایهٔ دریافت واقعی (SDR) برای پروژهٔ `satellite`. این بخش روی گوشی اجرا نمی‌شود؛ به یک کامپیوتر یا Raspberry Pi و یک گیرندهٔ RTL-SDR نیاز دارد.

## این بخش چه کاری می‌کند و چه کاری نمی‌کند

- **می‌کند:** زمان عبور ماهواره‌های آماتور/تله‌متری‌دار را روی مختصات شما حساب می‌کند، در همان بازه گیرنده را روی فرکانس درست روشن می‌کند، سیگنال را با `gr_satellites` رمزگشایی می‌کند و تله‌متری/تصویر را در یک API کوچک خصوصی در دسترس می‌گذارد.
- **نمی‌کند:** به هیچ ماهوارهٔ غیرآماتوری، نظامی یا تجاری «متصل» نمی‌شود. گوش‌دادن (دریافت) به سیگنال‌های آماتور/عمومی در بیشتر کشورها بدون مجوز قانونی است؛ **ارسال** به هر ماهواره‌ای، حتی آماتور، نیازمند مجوز رادیوآماتور است و در این کد پیاده‌سازی نشده.

## معماری

```
CelesTrak (TLE/OMM) ──▶ predict.py ──▶ capture.py ──▶ rtl_fm | nc ─▶ gr_satellites
                             │                                         │
                             ▼                                        ▼
                        relay_api.py (FastAPI) ◀── telemetry/KISS/images در data_dir
                             │
                   (اختیاری) Cloudflare Tunnel/ngrok
                             │
                             ▼
                 وب‌اپ در GitHub Pages (پنل «ایستگاه SDR»)
```

## نصب (Raspberry Pi OS / Debian / Ubuntu)

```bash
sudo apt update
sudo apt install -y rtl-sdr gnuradio gr-osmosdr netcat-openbsd python3-venv git
pip install gr-satellites   # یا طبق نصب رسمی: https://gr-satellites.readthedocs.io/en/latest/installation.html

cd ground-station
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

cp config.yaml config.local.yaml
# config.local.yaml را ویرایش کنید: مختصات ایستگاه، ماهواره(ها)، api_key
```

بررسی کنید `rtl_test` دانگل را می‌بیند و `gr_satellites --list_satellites` اسم ماهوارهٔ موردنظرتان را دارد.

## اجرا

```bash
python3 run.py config.local.yaml
```

برای اجرای دائمی، `systemd/groundstation.service` را به `/etc/systemd/system/` کپی کنید، مسیرها و `User=` را اصلاح کنید و:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now groundstation
```

## دیدن داده از وب‌اپ (اختیاری)

relay فقط روی شبکهٔ محلی گوش می‌دهد. برای دیدنش از وب‌اپ (که روی GitHub Pages است)، به یک آدرس عمومی HTTPS نیاز دارید. ساده‌ترین راه بدون تنظیم پیچیده:

```bash
# نصب cloudflared، سپس:
cloudflared tunnel --url http://localhost:8787
```

آدرسی مثل `https://xxxx.trycloudflare.com` می‌دهد. **این آدرس هر بار که دستور را دوباره اجرا کنید عوض می‌شود**، مگر با یک Tunnel نام‌دار (نیازمند حساب Cloudflare) آن را ثابت کنید. این آدرس را همراه با `api_key` از `config.local.yaml` در پنل «ایستگاه SDR» وب‌اپ وارد کنید.

توجه امنیتی: `api_key` تنها لایهٔ احراز هویت relay است. آن را مخفی نگه دارید و در صورت لو رفتن در `config.local.yaml` عوض کنید.

## محدودیت‌ها و فرضیات (صادقانه)

- **داپلر:** این کد وسط عبور، فرکانس را دوباره تنظیم نمی‌کند. برای باندهای VHF/UHF آماتور، جابه‌جایی داپلر معمولاً چند کیلوهرتز است و اغلب داخل پهنای باند دمدولاتور می‌ماند؛ این یک برآورد مهندسی است، نه نتیجهٔ تست روی یک عبور واقعی در این پروژه. اگر نزدیک AOS/LOS سیگنال ضعیف بود، اول همین را بررسی کنید.
- **خط لولهٔ SDR:** روش `rtl_fm | nc` و `gr_satellites --udp` مطابق مستندات رسمی gr-satellites است (پیوند در کد). این خط لوله را اجرا نکرده‌ام؛ ممکن است بسته به نسخهٔ سیستم‌عامل، فلگ‌های `rtl_fm` یا رفتار `nc` کمی فرق کند.
- **sgp4init:** ترتیب پارامترها از مستندات و سورس رسمی کتابخانهٔ `sgp4` پایتون تأیید شده، ولی چون این محیط دسترسی اینترنت ندارد، خروجی عددی `predict.py` را اجرا و با مقدار شناخته‌شده تطبیق نداده‌ام. قبل از اعتماد کامل، یک بار خروجی AOS/LOS را با یک ابزار شناخته‌شده (مثل Gpredict) برای یک ماهوارهٔ آشنا مقایسه کنید.
- **اسم ماهواره در `gr_satellites`:** باید دقیقاً با یکی از ورودی‌های `gr_satellites --list_satellites` یا شمارهٔ NORAD مطابق باشد، وگرنه رمزگشایی تله‌متری انجام نمی‌شود (فریم خام هگزادسیمال چاپ می‌شود).
- این relay را باز (بدون `api_key` قوی) در اینترنت نگذارید.
