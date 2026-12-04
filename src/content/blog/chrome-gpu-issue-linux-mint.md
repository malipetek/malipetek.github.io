---
title: "How I Solved Chrome GPU Issue on My Linux Mint"
category: linux
date: 2023-03-10
summary: "Chrome would not render maximized on Mint + XFCE. The fix was a 20-intel.conf I had to dig out of archive.org."
---

I was using **Linux Mint** with **Cinnamon** for quite a while. I got tired of Cinnamon crashing often and Chrome DevTools being slow too. I was unable to open, let's say, 6-8 DevTools windows. It would make my system so slow it bothered me. I remember it was better when I was using Windows actually.


First I transitioned to the XFCE desktop environment, hoping it would be better since it is known for its lightweightness.

Then I went ahead and enabled all hardware acceleration flags in **Chrome**. However, there was an issue: **Chrome** would not render when it was maximized, or sometimes when I opened a second maximized window.

I have Mesa drivers on my system so I should be able to use my Intel HD4000 (Ivy Bridge) GPU for OpenGL.

First I thought maybe my Mesa installation was not correct.

I tried uninstalling the existing libdrm package. It actually removed many other packages, **never do it**.

Finally, I understood the issue was this thing called X11, I don't even know what it is exactly. But it is something like a software bridge between lower-level GPU libraries and your window manager.

Simply by trial and error and googling everything that came to my mind, I finally found this article.

[https://www.techzim.co.zw/2017/06/tuning-intel-graphics-card-ubuntu-16-04/](https://www.techzim.co.zw/2017/06/tuning-intel-graphics-card-ubuntu-16-04/)


However, the file contents were not visible.

I went to archive.org and found the previous version.
[Previous Version](https://web.archive.org/web/20191019025026/https://www.techzim.co.zw/2017/06/tuning-intel-graphics-card-ubuntu-16-04/)

On my system I did not have `20-intel.conf` in my `/usr/share/X11/xorg.conf.d/` directory. So I created one:

`sudo touch /usr/share/X11/xorg.conf.d/20-intel.conf`

And I opened the file:

`sudo gedit /usr/share/X11/xorg.conf.d/20-intel.conf`

Pasted the content, saved, and rebooted.

```
Section "Device"
        Identifier  "card0"
        Driver      "intel"
        Option      "Backlight"  "intel_backlight"
	Option 	    "AccelMethod" "sna"
	Option      "TearFree" "true"
	Option 	    "DRI" "3"
        BusID       "PCI:0:2:0"
EndSection
```

Just like that, now I can run the desktop and browser with GPU support (hardware acceleration).

