---
title: "Access Google Drive Reliably in Ubuntu"
category: linux
date: 2019-11-29
summary: "Ubuntu Online Accounts takes a minute to load the drive folder. ocamlfuse opens it instantly."
---

# Access Google Drive Reliably in Ubuntu
## The Context

Recently I migrated from Win10 to Ubuntu as my main OS. 

I tried migrating before but problems always held me back from reaping greater benefits it brings.

This time it was better. I installed Cinnamon DE and felt at home.

## The Problem

For collaboration on some projects and for this blog, I use Google Drive. 
I like to have it in my file manager so I can see my files like local files. 
> Of course it is always possible to access the web-based UI but I like the feeling of local in file manager and other text editors.

Ubuntu has an "Online Accounts" section in settings. It is great; it allows me to add a Google account and turn on "file sync" and my drive folder appears in the locations sidebar of file manager (Nautilus).

However when you click it, **it takes around a minute** to load the root of the Google Drive folder.

Maybe it is downloading all subdirectories and stuff, whatever. **It is not usable.**

## The Solution

I've found the solution here: [Google Drive on Ubuntu 18.04 Bionic Beaver Linux](https://linuxconfig.org/google-drive-on-ubuntu-18-04-bionic-beaver-linux)

The second section of this article mentions
[ocamlfuse](https://github.com/astrada/google-drive-ocamlfuse) as an alternative. This is a much better solution. It opens the root directory instantly.

Here is how to set it up:

``` bash
sudo add-apt-repository ppa:alessandro-strada/ppa
```
``` bash
 sudo apt install google-drive-ocamlfuse 
```
``` bash
 mkdir ~/google-drive
```
```bash  
google-drive-ocamlfuse ~/google-drive
```

Then go to "Startup Applications Preferences" and add a new entry, give a name of your choice and paste this into the "Command" field:
``` bash 
google-drive-ocamlfuse ~/google-drive
```

 ![startup_ocamlfuse](https://i.loli.net/2019/11/29/gYfVw9zP3BrDxKl.png)

 ## End

 You are done, open the file manager and click on "google-drive" folder and see for yourself if it is faster.

 ![file manager](https://i.loli.net/2019/11/29/DVcmFg9a2T5ejQx.png)
