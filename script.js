/**
 * Diff Match and Patch
 * Copyright 2018 The diff-match-patch Authors.
 * https://github.com/google/diff-match-patch
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview Computes the difference between two texts to create a patch.
 * Applies the patch onto another text, allowing for errors.
 * @author fraser@google.com (Neil Fraser)
 */

/**
 * Class containing the diff, match and patch methods.
 * @constructor
 */
var diff_match_patch = function () {
  // Defaults.
  // Redefine these in your program to override the defaults.

  // Number of seconds to map a diff before giving up (0 for infinity).
  this.Diff_Timeout = 1.0;
  // Cost of an empty edit operation in terms of edit characters.
  this.Diff_EditCost = 4;
  // At what point is no match declared (0.0 = perfection, 1.0 = very loose).
  this.Match_Threshold = 0.5;
  // How far to search for a match (0 = exact location, 1000+ = broad match).
  // A match this many characters away from the expected location will add
  // 1.0 to the score (0.0 is a perfect match).
  this.Match_Distance = 1000;
  // When deleting a large block of text (over ~64 characters), how close do
  // the contents have to be to match the expected contents. (0.0 = perfection,
  // 1.0 = very loose).  Note that Match_Threshold controls how closely the
  // end points of a delete need to match.
  this.Patch_DeleteThreshold = 0.5;
  // Chunk size for context length.
  this.Patch_Margin = 4;

  // The number of bits in an int.
  this.Match_MaxBits = 32;
};

//  DIFF FUNCTIONS

/**
 * The data structure representing a diff is an array of tuples:
 * [[DIFF_DELETE, 'Hello'], [DIFF_INSERT, 'Goodbye'], [DIFF_EQUAL, ' world.']]
 * which means: delete 'Hello', add 'Goodbye' and keep ' world.'
 */
var DIFF_DELETE = -1;
var DIFF_INSERT = 1;
var DIFF_EQUAL = 0;

/**
 * Class representing one diff tuple.
 * ~Attempts to look like a two-element array (which is what this used to be).~
 * Constructor returns an actual two-element array, to allow destructing @JackuB
 * See https://github.com/JackuB/diff-match-patch/issues/14 for details
 * @param {number} op Operation, one of: DIFF_DELETE, DIFF_INSERT, DIFF_EQUAL.
 * @param {string} text Text to be deleted, inserted, or retained.
 * @constructor
 */
diff_match_patch.Diff = function (op, text) {
  return [op, text];
};

/**
 * Find the differences between two texts.  Simplifies the problem by stripping
 * any common prefix or suffix off the texts before diffing.
 * @param {string} text1 Old string to be diffed.
 * @param {string} text2 New string to be diffed.
 * @param {boolean=} opt_checklines Optional speedup flag. If present and false,
 *     then don't run a line-level diff first to identify the changed areas.
 *     Defaults to true, which does a faster, slightly less optimal diff.
 * @param {number=} opt_deadline Optional time when the diff should be complete
 *     by.  Used internally for recursive calls.  Users should set DiffTimeout
 *     instead.
 * @return {!Array.<!diff_match_patch.Diff>} Array of diff tuples.
 */
diff_match_patch.prototype.diff_main = function (
  text1,
  text2,
  opt_checklines,
  opt_deadline,
) {
  // Set a deadline by which time the diff must be complete.
  if (typeof opt_deadline == "undefined") {
    if (this.Diff_Timeout <= 0) {
      opt_deadline = Number.MAX_VALUE;
    } else {
      opt_deadline = new Date().getTime() + this.Diff_Timeout * 1000;
    }
  }
  var deadline = opt_deadline;

  // Check for null inputs.
  if (text1 == null || text2 == null) {
    throw new Error("Null input. (diff_main)");
  }

  // Check for equality (speedup).
  if (text1 == text2) {
    if (text1) {
      return [new diff_match_patch.Diff(DIFF_EQUAL, text1)];
    }
    return [];
  }

  if (typeof opt_checklines == "undefined") {
    opt_checklines = true;
  }
  var checklines = opt_checklines;

  // Trim off common prefix (speedup).
  var commonlength = this.diff_commonPrefix(text1, text2);
  var commonprefix = text1.substring(0, commonlength);
  text1 = text1.substring(commonlength);
  text2 = text2.substring(commonlength);

  // Trim off common suffix (speedup).
  commonlength = this.diff_commonSuffix(text1, text2);
  var commonsuffix = text1.substring(text1.length - commonlength);
  text1 = text1.substring(0, text1.length - commonlength);
  text2 = text2.substring(0, text2.length - commonlength);

  // Compute the diff on the middle block.
  var diffs = this.diff_compute_(text1, text2, checklines, deadline);

  // Restore the prefix and suffix.
  if (commonprefix) {
    diffs.unshift(new diff_match_patch.Diff(DIFF_EQUAL, commonprefix));
  }
  if (commonsuffix) {
    diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, commonsuffix));
  }
  this.diff_cleanupMerge(diffs);
  return diffs;
};

/**
 * Find the differences between two texts.  Assumes that the texts do not
 * have any common prefix or suffix.
 * @param {string} text1 Old string to be diffed.
 * @param {string} text2 New string to be diffed.
 * @param {boolean} checklines Speedup flag.  If false, then don't run a
 *     line-level diff first to identify the changed areas.
 *     If true, then run a faster, slightly less optimal diff.
 * @param {number} deadline Time when the diff should be complete by.
 * @return {!Array.<!diff_match_patch.Diff>} Array of diff tuples.
 * @private
 */
diff_match_patch.prototype.diff_compute_ = function (
  text1,
  text2,
  checklines,
  deadline,
) {
  var diffs;

  if (!text1) {
    // Just add some text (speedup).
    return [new diff_match_patch.Diff(DIFF_INSERT, text2)];
  }

  if (!text2) {
    // Just delete some text (speedup).
    return [new diff_match_patch.Diff(DIFF_DELETE, text1)];
  }

  var longtext = text1.length > text2.length ? text1 : text2;
  var shorttext = text1.length > text2.length ? text2 : text1;
  var i = longtext.indexOf(shorttext);
  if (i != -1) {
    // Shorter text is inside the longer text (speedup).
    diffs = [
      new diff_match_patch.Diff(DIFF_INSERT, longtext.substring(0, i)),
      new diff_match_patch.Diff(DIFF_EQUAL, shorttext),
      new diff_match_patch.Diff(
        DIFF_INSERT,
        longtext.substring(i + shorttext.length),
      ),
    ];
    // Swap insertions for deletions if diff is reversed.
    if (text1.length > text2.length) {
      diffs[0][0] = diffs[2][0] = DIFF_DELETE;
    }
    return diffs;
  }

  if (shorttext.length == 1) {
    // Single character string.
    // After the previous speedup, the character can't be an equality.
    return [
      new diff_match_patch.Diff(DIFF_DELETE, text1),
      new diff_match_patch.Diff(DIFF_INSERT, text2),
    ];
  }

  // Check to see if the problem can be split in two.
  var hm = this.diff_halfMatch_(text1, text2);
  if (hm) {
    // A half-match was found, sort out the return data.
    var text1_a = hm[0];
    var text1_b = hm[1];
    var text2_a = hm[2];
    var text2_b = hm[3];
    var mid_common = hm[4];
    // Send both pairs off for separate processing.
    var diffs_a = this.diff_main(text1_a, text2_a, checklines, deadline);
    var diffs_b = this.diff_main(text1_b, text2_b, checklines, deadline);
    // Merge the results.
    return diffs_a.concat(
      [new diff_match_patch.Diff(DIFF_EQUAL, mid_common)],
      diffs_b,
    );
  }

  if (checklines && text1.length > 100 && text2.length > 100) {
    return this.diff_lineMode_(text1, text2, deadline);
  }

  return this.diff_bisect_(text1, text2, deadline);
};

/**
 * Do a quick line-level diff on both strings, then rediff the parts for
 * greater accuracy.
 * This speedup can produce non-minimal diffs.
 * @param {string} text1 Old string to be diffed.
 * @param {string} text2 New string to be diffed.
 * @param {number} deadline Time when the diff should be complete by.
 * @return {!Array.<!diff_match_patch.Diff>} Array of diff tuples.
 * @private
 */
diff_match_patch.prototype.diff_lineMode_ = function (text1, text2, deadline) {
  // Scan the text on a line-by-line basis first.
  var a = this.diff_linesToChars_(text1, text2);
  text1 = a.chars1;
  text2 = a.chars2;
  var linearray = a.lineArray;

  var diffs = this.diff_main(text1, text2, false, deadline);

  // Convert the diff back to original text.
  this.diff_charsToLines_(diffs, linearray);
  // Eliminate freak matches (e.g. blank lines)
  this.diff_cleanupSemantic(diffs);

  // Rediff any replacement blocks, this time character-by-character.
  // Add a dummy entry at the end.
  diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, ""));
  var pointer = 0;
  var count_delete = 0;
  var count_insert = 0;
  var text_delete = "";
  var text_insert = "";
  while (pointer < diffs.length) {
    switch (diffs[pointer][0]) {
      case DIFF_INSERT:
        count_insert++;
        text_insert += diffs[pointer][1];
        break;
      case DIFF_DELETE:
        count_delete++;
        text_delete += diffs[pointer][1];
        break;
      case DIFF_EQUAL:
        // Upon reaching an equality, check for prior redundancies.
        if (count_delete >= 1 && count_insert >= 1) {
          // Delete the offending records and add the merged ones.
          diffs.splice(
            pointer - count_delete - count_insert,
            count_delete + count_insert,
          );
          pointer = pointer - count_delete - count_insert;
          var subDiff = this.diff_main(
            text_delete,
            text_insert,
            false,
            deadline,
          );
          for (var j = subDiff.length - 1; j >= 0; j--) {
            diffs.splice(pointer, 0, subDiff[j]);
          }
          pointer = pointer + subDiff.length;
        }
        count_insert = 0;
        count_delete = 0;
        text_delete = "";
        text_insert = "";
        break;
    }
    pointer++;
  }
  diffs.pop(); // Remove the dummy entry at the end.

  return diffs;
};

/**
 * Find the 'middle snake' of a diff, split the problem in two
 * and return the recursively constructed diff.
 * See Myers 1986 paper: An O(ND) Difference Algorithm and Its Variations.
 * @param {string} text1 Old string to be diffed.
 * @param {string} text2 New string to be diffed.
 * @param {number} deadline Time at which to bail if not yet complete.
 * @return {!Array.<!diff_match_patch.Diff>} Array of diff tuples.
 * @private
 */
diff_match_patch.prototype.diff_bisect_ = function (text1, text2, deadline) {
  // Cache the text lengths to prevent multiple calls.
  var text1_length = text1.length;
  var text2_length = text2.length;
  var max_d = Math.ceil((text1_length + text2_length) / 2);
  var v_offset = max_d;
  var v_length = 2 * max_d;
  var v1 = new Array(v_length);
  var v2 = new Array(v_length);
  // Setting all elements to -1 is faster in Chrome & Firefox than mixing
  // integers and undefined.
  for (var x = 0; x < v_length; x++) {
    v1[x] = -1;
    v2[x] = -1;
  }
  v1[v_offset + 1] = 0;
  v2[v_offset + 1] = 0;
  var delta = text1_length - text2_length;
  // If the total number of characters is odd, then the front path will collide
  // with the reverse path.
  var front = delta % 2 != 0;
  // Offsets for start and end of k loop.
  // Prevents mapping of space beyond the grid.
  var k1start = 0;
  var k1end = 0;
  var k2start = 0;
  var k2end = 0;
  for (var d = 0; d < max_d; d++) {
    // Bail out if deadline is reached.
    if (new Date().getTime() > deadline) {
      break;
    }

    // Walk the front path one step.
    for (var k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
      var k1_offset = v_offset + k1;
      var x1;
      if (k1 == -d || (k1 != d && v1[k1_offset - 1] < v1[k1_offset + 1])) {
        x1 = v1[k1_offset + 1];
      } else {
        x1 = v1[k1_offset - 1] + 1;
      }
      var y1 = x1 - k1;
      while (
        x1 < text1_length &&
        y1 < text2_length &&
        text1.charAt(x1) == text2.charAt(y1)
      ) {
        x1++;
        y1++;
      }
      v1[k1_offset] = x1;
      if (x1 > text1_length) {
        // Ran off the right of the graph.
        k1end += 2;
      } else if (y1 > text2_length) {
        // Ran off the bottom of the graph.
        k1start += 2;
      } else if (front) {
        var k2_offset = v_offset + delta - k1;
        if (k2_offset >= 0 && k2_offset < v_length && v2[k2_offset] != -1) {
          // Mirror x2 onto top-left coordinate system.
          var x2 = text1_length - v2[k2_offset];
          if (x1 >= x2) {
            // Overlap detected.
            return this.diff_bisectSplit_(text1, text2, x1, y1, deadline);
          }
        }
      }
    }

    // Walk the reverse path one step.
    for (var k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
      var k2_offset = v_offset + k2;
      var x2;
      if (k2 == -d || (k2 != d && v2[k2_offset - 1] < v2[k2_offset + 1])) {
        x2 = v2[k2_offset + 1];
      } else {
        x2 = v2[k2_offset - 1] + 1;
      }
      var y2 = x2 - k2;
      while (
        x2 < text1_length &&
        y2 < text2_length &&
        text1.charAt(text1_length - x2 - 1) ==
          text2.charAt(text2_length - y2 - 1)
      ) {
        x2++;
        y2++;
      }
      v2[k2_offset] = x2;
      if (x2 > text1_length) {
        // Ran off the left of the graph.
        k2end += 2;
      } else if (y2 > text2_length) {
        // Ran off the top of the graph.
        k2start += 2;
      } else if (!front) {
        var k1_offset = v_offset + delta - k2;
        if (k1_offset >= 0 && k1_offset < v_length && v1[k1_offset] != -1) {
          var x1 = v1[k1_offset];
          var y1 = v_offset + x1 - k1_offset;
          // Mirror x2 onto top-left coordinate system.
          x2 = text1_length - x2;
          if (x1 >= x2) {
            // Overlap detected.
            return this.diff_bisectSplit_(text1, text2, x1, y1, deadline);
          }
        }
      }
    }
  }
  // Diff took too long and hit the deadline or
  // number of diffs equals number of characters, no commonality at all.
  return [
    new diff_match_patch.Diff(DIFF_DELETE, text1),
    new diff_match_patch.Diff(DIFF_INSERT, text2),
  ];
};

/**
 * Given the location of the 'middle snake', split the diff in two parts
 * and recurse.
 * @param {string} text1 Old string to be diffed.
 * @param {string} text2 New string to be diffed.
 * @param {number} x Index of split point in text1.
 * @param {number} y Index of split point in text2.
 * @param {number} deadline Time at which to bail if not yet complete.
 * @return {!Array.<!diff_match_patch.Diff>} Array of diff tuples.
 * @private
 */
diff_match_patch.prototype.diff_bisectSplit_ = function (
  text1,
  text2,
  x,
  y,
  deadline,
) {
  var text1a = text1.substring(0, x);
  var text2a = text2.substring(0, y);
  var text1b = text1.substring(x);
  var text2b = text2.substring(y);

  // Compute both diffs serially.
  var diffs = this.diff_main(text1a, text2a, false, deadline);
  var diffsb = this.diff_main(text1b, text2b, false, deadline);

  return diffs.concat(diffsb);
};

/**
 * Split two texts into an array of strings.  Reduce the texts to a string of
 * hashes where each Unicode character represents one line.
 * @param {string} text1 First string.
 * @param {string} text2 Second string.
 * @return {{chars1: string, chars2: string, lineArray: !Array.<string>}}
 *     An object containing the encoded text1, the encoded text2 and
 *     the array of unique strings.
 *     The zeroth element of the array of unique strings is intentionally blank.
 * @private
 */
diff_match_patch.prototype.diff_linesToChars_ = function (text1, text2) {
  var lineArray = []; // e.g. lineArray[4] == 'Hello\n'
  var lineHash = {}; // e.g. lineHash['Hello\n'] == 4

  // '\x00' is a valid character, but various debuggers don't like it.
  // So we'll insert a junk entry to avoid generating a null character.
  lineArray[0] = "";

  /**
   * Split a text into an array of strings.  Reduce the texts to a string of
   * hashes where each Unicode character represents one line.
   * Modifies linearray and linehash through being a closure.
   * @param {string} text String to encode.
   * @return {string} Encoded string.
   * @private
   */
  function diff_linesToCharsMunge_(text) {
    var chars = "";
    // Walk the text, pulling out a substring for each line.
    // text.split('\n') would would temporarily double our memory footprint.
    // Modifying text would create many large strings to garbage collect.
    var lineStart = 0;
    var lineEnd = -1;
    // Keeping our own length variable is faster than looking it up.
    var lineArrayLength = lineArray.length;
    while (lineEnd < text.length - 1) {
      lineEnd = text.indexOf("\n", lineStart);
      if (lineEnd == -1) {
        lineEnd = text.length - 1;
      }
      var line = text.substring(lineStart, lineEnd + 1);

      if (
        lineHash.hasOwnProperty
          ? lineHash.hasOwnProperty(line)
          : lineHash[line] !== undefined
      ) {
        chars += String.fromCharCode(lineHash[line]);
      } else {
        if (lineArrayLength == maxLines) {
          // Bail out at 65535 because
          // String.fromCharCode(65536) == String.fromCharCode(0)
          line = text.substring(lineStart);
          lineEnd = text.length;
        }
        chars += String.fromCharCode(lineArrayLength);
        lineHash[line] = lineArrayLength;
        lineArray[lineArrayLength++] = line;
      }
      lineStart = lineEnd + 1;
    }
    return chars;
  }
  // Allocate 2/3rds of the space for text1, the rest for text2.
  var maxLines = 40000;
  var chars1 = diff_linesToCharsMunge_(text1);
  maxLines = 65535;
  var chars2 = diff_linesToCharsMunge_(text2);
  return { chars1: chars1, chars2: chars2, lineArray: lineArray };
};

/**
 * Rehydrate the text in a diff from a string of line hashes to real lines of
 * text.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @param {!Array.<string>} lineArray Array of unique strings.
 * @private
 */
diff_match_patch.prototype.diff_charsToLines_ = function (diffs, lineArray) {
  for (var i = 0; i < diffs.length; i++) {
    var chars = diffs[i][1];
    var text = [];
    for (var j = 0; j < chars.length; j++) {
      text[j] = lineArray[chars.charCodeAt(j)];
    }
    diffs[i][1] = text.join("");
  }
};

/**
 * Determine the common prefix of two strings.
 * @param {string} text1 First string.
 * @param {string} text2 Second string.
 * @return {number} The number of characters common to the start of each
 *     string.
 */
diff_match_patch.prototype.diff_commonPrefix = function (text1, text2) {
  // Quick check for common null cases.
  if (!text1 || !text2 || text1.charAt(0) != text2.charAt(0)) {
    return 0;
  }
  // Binary search.
  // Performance analysis: https://neil.fraser.name/news/2007/10/09/
  var pointermin = 0;
  var pointermax = Math.min(text1.length, text2.length);
  var pointermid = pointermax;
  var pointerstart = 0;
  while (pointermin < pointermid) {
    if (
      text1.substring(pointerstart, pointermid) ==
      text2.substring(pointerstart, pointermid)
    ) {
      pointermin = pointermid;
      pointerstart = pointermin;
    } else {
      pointermax = pointermid;
    }
    pointermid = Math.floor((pointermax - pointermin) / 2 + pointermin);
  }
  return pointermid;
};

/**
 * Determine the common suffix of two strings.
 * @param {string} text1 First string.
 * @param {string} text2 Second string.
 * @return {number} The number of characters common to the end of each string.
 */
diff_match_patch.prototype.diff_commonSuffix = function (text1, text2) {
  // Quick check for common null cases.
  if (
    !text1 ||
    !text2 ||
    text1.charAt(text1.length - 1) != text2.charAt(text2.length - 1)
  ) {
    return 0;
  }
  // Binary search.
  // Performance analysis: https://neil.fraser.name/news/2007/10/09/
  var pointermin = 0;
  var pointermax = Math.min(text1.length, text2.length);
  var pointermid = pointermax;
  var pointerend = 0;
  while (pointermin < pointermid) {
    if (
      text1.substring(text1.length - pointermid, text1.length - pointerend) ==
      text2.substring(text2.length - pointermid, text2.length - pointerend)
    ) {
      pointermin = pointermid;
      pointerend = pointermin;
    } else {
      pointermax = pointermid;
    }
    pointermid = Math.floor((pointermax - pointermin) / 2 + pointermin);
  }
  return pointermid;
};

/**
 * Determine if the suffix of one string is the prefix of another.
 * @param {string} text1 First string.
 * @param {string} text2 Second string.
 * @return {number} The number of characters common to the end of the first
 *     string and the start of the second string.
 * @private
 */
diff_match_patch.prototype.diff_commonOverlap_ = function (text1, text2) {
  // Cache the text lengths to prevent multiple calls.
  var text1_length = text1.length;
  var text2_length = text2.length;
  // Eliminate the null case.
  if (text1_length == 0 || text2_length == 0) {
    return 0;
  }
  // Truncate the longer string.
  if (text1_length > text2_length) {
    text1 = text1.substring(text1_length - text2_length);
  } else if (text1_length < text2_length) {
    text2 = text2.substring(0, text1_length);
  }
  var text_length = Math.min(text1_length, text2_length);
  // Quick check for the worst case.
  if (text1 == text2) {
    return text_length;
  }

  // Start by looking for a single character match
  // and increase length until no match is found.
  // Performance analysis: https://neil.fraser.name/news/2010/11/04/
  var best = 0;
  var length = 1;
  while (true) {
    var pattern = text1.substring(text_length - length);
    var found = text2.indexOf(pattern);
    if (found == -1) {
      return best;
    }
    length += found;
    if (
      found == 0 ||
      text1.substring(text_length - length) == text2.substring(0, length)
    ) {
      best = length;
      length++;
    }
  }
};

/**
 * Do the two texts share a substring which is at least half the length of the
 * longer text?
 * This speedup can produce non-minimal diffs.
 * @param {string} text1 First string.
 * @param {string} text2 Second string.
 * @return {Array.<string>} Five element Array, containing the prefix of
 *     text1, the suffix of text1, the prefix of text2, the suffix of
 *     text2 and the common middle.  Or null if there was no match.
 * @private
 */
diff_match_patch.prototype.diff_halfMatch_ = function (text1, text2) {
  if (this.Diff_Timeout <= 0) {
    // Don't risk returning a non-optimal diff if we have unlimited time.
    return null;
  }
  var longtext = text1.length > text2.length ? text1 : text2;
  var shorttext = text1.length > text2.length ? text2 : text1;
  if (longtext.length < 4 || shorttext.length * 2 < longtext.length) {
    return null; // Pointless.
  }
  var dmp = this; // 'this' becomes 'window' in a closure.

  /**
   * Does a substring of shorttext exist within longtext such that the substring
   * is at least half the length of longtext?
   * Closure, but does not reference any external variables.
   * @param {string} longtext Longer string.
   * @param {string} shorttext Shorter string.
   * @param {number} i Start index of quarter length substring within longtext.
   * @return {Array.<string>} Five element Array, containing the prefix of
   *     longtext, the suffix of longtext, the prefix of shorttext, the suffix
   *     of shorttext and the common middle.  Or null if there was no match.
   * @private
   */
  function diff_halfMatchI_(longtext, shorttext, i) {
    // Start with a 1/4 length substring at position i as a seed.
    var seed = longtext.substring(i, i + Math.floor(longtext.length / 4));
    var j = -1;
    var best_common = "";
    var best_longtext_a, best_longtext_b, best_shorttext_a, best_shorttext_b;
    while ((j = shorttext.indexOf(seed, j + 1)) != -1) {
      var prefixLength = dmp.diff_commonPrefix(
        longtext.substring(i),
        shorttext.substring(j),
      );
      var suffixLength = dmp.diff_commonSuffix(
        longtext.substring(0, i),
        shorttext.substring(0, j),
      );
      if (best_common.length < suffixLength + prefixLength) {
        best_common =
          shorttext.substring(j - suffixLength, j) +
          shorttext.substring(j, j + prefixLength);
        best_longtext_a = longtext.substring(0, i - suffixLength);
        best_longtext_b = longtext.substring(i + prefixLength);
        best_shorttext_a = shorttext.substring(0, j - suffixLength);
        best_shorttext_b = shorttext.substring(j + prefixLength);
      }
    }
    if (best_common.length * 2 >= longtext.length) {
      return [
        best_longtext_a,
        best_longtext_b,
        best_shorttext_a,
        best_shorttext_b,
        best_common,
      ];
    } else {
      return null;
    }
  }

  // First check if the second quarter is the seed for a half-match.
  var hm1 = diff_halfMatchI_(
    longtext,
    shorttext,
    Math.ceil(longtext.length / 4),
  );
  // Check again based on the third quarter.
  var hm2 = diff_halfMatchI_(
    longtext,
    shorttext,
    Math.ceil(longtext.length / 2),
  );
  var hm;
  if (!hm1 && !hm2) {
    return null;
  } else if (!hm2) {
    hm = hm1;
  } else if (!hm1) {
    hm = hm2;
  } else {
    // Both matched.  Select the longest.
    hm = hm1[4].length > hm2[4].length ? hm1 : hm2;
  }

  // A half-match was found, sort out the return data.
  var text1_a, text1_b, text2_a, text2_b;
  if (text1.length > text2.length) {
    text1_a = hm[0];
    text1_b = hm[1];
    text2_a = hm[2];
    text2_b = hm[3];
  } else {
    text2_a = hm[0];
    text2_b = hm[1];
    text1_a = hm[2];
    text1_b = hm[3];
  }
  var mid_common = hm[4];
  return [text1_a, text1_b, text2_a, text2_b, mid_common];
};

/**
 * Reduce the number of edits by eliminating semantically trivial equalities.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 */
diff_match_patch.prototype.diff_cleanupSemantic = function (diffs) {
  var changes = false;
  var equalities = []; // Stack of indices where equalities are found.
  var equalitiesLength = 0; // Keeping our own length var is faster in JS.
  /** @type {?string} */
  var lastEquality = null;
  // Always equal to diffs[equalities[equalitiesLength - 1]][1]
  var pointer = 0; // Index of current position.
  // Number of characters that changed prior to the equality.
  var length_insertions1 = 0;
  var length_deletions1 = 0;
  // Number of characters that changed after the equality.
  var length_insertions2 = 0;
  var length_deletions2 = 0;
  while (pointer < diffs.length) {
    if (diffs[pointer][0] == DIFF_EQUAL) {
      // Equality found.
      equalities[equalitiesLength++] = pointer;
      length_insertions1 = length_insertions2;
      length_deletions1 = length_deletions2;
      length_insertions2 = 0;
      length_deletions2 = 0;
      lastEquality = diffs[pointer][1];
    } else {
      // An insertion or deletion.
      if (diffs[pointer][0] == DIFF_INSERT) {
        length_insertions2 += diffs[pointer][1].length;
      } else {
        length_deletions2 += diffs[pointer][1].length;
      }
      // Eliminate an equality that is smaller or equal to the edits on both
      // sides of it.
      if (
        lastEquality &&
        lastEquality.length <=
          Math.max(length_insertions1, length_deletions1) &&
        lastEquality.length <= Math.max(length_insertions2, length_deletions2)
      ) {
        // Duplicate record.
        diffs.splice(
          equalities[equalitiesLength - 1],
          0,
          new diff_match_patch.Diff(DIFF_DELETE, lastEquality),
        );
        // Change second copy to insert.
        diffs[equalities[equalitiesLength - 1] + 1][0] = DIFF_INSERT;
        // Throw away the equality we just deleted.
        equalitiesLength--;
        // Throw away the previous equality (it needs to be reevaluated).
        equalitiesLength--;
        pointer = equalitiesLength > 0 ? equalities[equalitiesLength - 1] : -1;
        length_insertions1 = 0; // Reset the counters.
        length_deletions1 = 0;
        length_insertions2 = 0;
        length_deletions2 = 0;
        lastEquality = null;
        changes = true;
      }
    }
    pointer++;
  }

  // Normalize the diff.
  if (changes) {
    this.diff_cleanupMerge(diffs);
  }
  this.diff_cleanupSemanticLossless(diffs);

  // Find any overlaps between deletions and insertions.
  // e.g: <del>abcxxx</del><ins>xxxdef</ins>
  //   -> <del>abc</del>xxx<ins>def</ins>
  // e.g: <del>xxxabc</del><ins>defxxx</ins>
  //   -> <ins>def</ins>xxx<del>abc</del>
  // Only extract an overlap if it is as big as the edit ahead or behind it.
  pointer = 1;
  while (pointer < diffs.length) {
    if (
      diffs[pointer - 1][0] == DIFF_DELETE &&
      diffs[pointer][0] == DIFF_INSERT
    ) {
      var deletion = diffs[pointer - 1][1];
      var insertion = diffs[pointer][1];
      var overlap_length1 = this.diff_commonOverlap_(deletion, insertion);
      var overlap_length2 = this.diff_commonOverlap_(insertion, deletion);
      if (overlap_length1 >= overlap_length2) {
        if (
          overlap_length1 >= deletion.length / 2 ||
          overlap_length1 >= insertion.length / 2
        ) {
          // Overlap found.  Insert an equality and trim the surrounding edits.
          diffs.splice(
            pointer,
            0,
            new diff_match_patch.Diff(
              DIFF_EQUAL,
              insertion.substring(0, overlap_length1),
            ),
          );
          diffs[pointer - 1][1] = deletion.substring(
            0,
            deletion.length - overlap_length1,
          );
          diffs[pointer + 1][1] = insertion.substring(overlap_length1);
          pointer++;
        }
      } else {
        if (
          overlap_length2 >= deletion.length / 2 ||
          overlap_length2 >= insertion.length / 2
        ) {
          // Reverse overlap found.
          // Insert an equality and swap and trim the surrounding edits.
          diffs.splice(
            pointer,
            0,
            new diff_match_patch.Diff(
              DIFF_EQUAL,
              deletion.substring(0, overlap_length2),
            ),
          );
          diffs[pointer - 1][0] = DIFF_INSERT;
          diffs[pointer - 1][1] = insertion.substring(
            0,
            insertion.length - overlap_length2,
          );
          diffs[pointer + 1][0] = DIFF_DELETE;
          diffs[pointer + 1][1] = deletion.substring(overlap_length2);
          pointer++;
        }
      }
      pointer++;
    }
    pointer++;
  }
};

/**
 * Look for single edits surrounded on both sides by equalities
 * which can be shifted sideways to align the edit to a word boundary.
 * e.g: The c<ins>at c</ins>ame. -> The <ins>cat </ins>came.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 */
diff_match_patch.prototype.diff_cleanupSemanticLossless = function (diffs) {
  /**
   * Given two strings, compute a score representing whether the internal
   * boundary falls on logical boundaries.
   * Scores range from 6 (best) to 0 (worst).
   * Closure, but does not reference any external variables.
   * @param {string} one First string.
   * @param {string} two Second string.
   * @return {number} The score.
   * @private
   */
  function diff_cleanupSemanticScore_(one, two) {
    if (!one || !two) {
      // Edges are the best.
      return 6;
    }

    // Each port of this function behaves slightly differently due to
    // subtle differences in each language's definition of things like
    // 'whitespace'.  Since this function's purpose is largely cosmetic,
    // the choice has been made to use each language's native features
    // rather than force total conformity.
    var char1 = one.charAt(one.length - 1);
    var char2 = two.charAt(0);
    var nonAlphaNumeric1 = char1.match(diff_match_patch.nonAlphaNumericRegex_);
    var nonAlphaNumeric2 = char2.match(diff_match_patch.nonAlphaNumericRegex_);
    var whitespace1 =
      nonAlphaNumeric1 && char1.match(diff_match_patch.whitespaceRegex_);
    var whitespace2 =
      nonAlphaNumeric2 && char2.match(diff_match_patch.whitespaceRegex_);
    var lineBreak1 =
      whitespace1 && char1.match(diff_match_patch.linebreakRegex_);
    var lineBreak2 =
      whitespace2 && char2.match(diff_match_patch.linebreakRegex_);
    var blankLine1 =
      lineBreak1 && one.match(diff_match_patch.blanklineEndRegex_);
    var blankLine2 =
      lineBreak2 && two.match(diff_match_patch.blanklineStartRegex_);

    if (blankLine1 || blankLine2) {
      // Five points for blank lines.
      return 5;
    } else if (lineBreak1 || lineBreak2) {
      // Four points for line breaks.
      return 4;
    } else if (nonAlphaNumeric1 && !whitespace1 && whitespace2) {
      // Three points for end of sentences.
      return 3;
    } else if (whitespace1 || whitespace2) {
      // Two points for whitespace.
      return 2;
    } else if (nonAlphaNumeric1 || nonAlphaNumeric2) {
      // One point for non-alphanumeric.
      return 1;
    }
    return 0;
  }

  var pointer = 1;
  // Intentionally ignore the first and last element (don't need checking).
  while (pointer < diffs.length - 1) {
    if (
      diffs[pointer - 1][0] == DIFF_EQUAL &&
      diffs[pointer + 1][0] == DIFF_EQUAL
    ) {
      // This is a single edit surrounded by equalities.
      var equality1 = diffs[pointer - 1][1];
      var edit = diffs[pointer][1];
      var equality2 = diffs[pointer + 1][1];

      // First, shift the edit as far left as possible.
      var commonOffset = this.diff_commonSuffix(equality1, edit);
      if (commonOffset) {
        var commonString = edit.substring(edit.length - commonOffset);
        equality1 = equality1.substring(0, equality1.length - commonOffset);
        edit = commonString + edit.substring(0, edit.length - commonOffset);
        equality2 = commonString + equality2;
      }

      // Second, step character by character right, looking for the best fit.
      var bestEquality1 = equality1;
      var bestEdit = edit;
      var bestEquality2 = equality2;
      var bestScore =
        diff_cleanupSemanticScore_(equality1, edit) +
        diff_cleanupSemanticScore_(edit, equality2);
      while (edit.charAt(0) === equality2.charAt(0)) {
        equality1 += edit.charAt(0);
        edit = edit.substring(1) + equality2.charAt(0);
        equality2 = equality2.substring(1);
        var score =
          diff_cleanupSemanticScore_(equality1, edit) +
          diff_cleanupSemanticScore_(edit, equality2);
        // The >= encourages trailing rather than leading whitespace on edits.
        if (score >= bestScore) {
          bestScore = score;
          bestEquality1 = equality1;
          bestEdit = edit;
          bestEquality2 = equality2;
        }
      }

      if (diffs[pointer - 1][1] != bestEquality1) {
        // We have an improvement, save it back to the diff.
        if (bestEquality1) {
          diffs[pointer - 1][1] = bestEquality1;
        } else {
          diffs.splice(pointer - 1, 1);
          pointer--;
        }
        diffs[pointer][1] = bestEdit;
        if (bestEquality2) {
          diffs[pointer + 1][1] = bestEquality2;
        } else {
          diffs.splice(pointer + 1, 1);
          pointer--;
        }
      }
    }
    pointer++;
  }
};

// Define some regex patterns for matching boundaries.
diff_match_patch.nonAlphaNumericRegex_ = /[^a-zA-Z0-9]/;
diff_match_patch.whitespaceRegex_ = /\s/;
diff_match_patch.linebreakRegex_ = /[\r\n]/;
diff_match_patch.blanklineEndRegex_ = /\n\r?\n$/;
diff_match_patch.blanklineStartRegex_ = /^\r?\n\r?\n/;

/**
 * Reduce the number of edits by eliminating operationally trivial equalities.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 */
diff_match_patch.prototype.diff_cleanupEfficiency = function (diffs) {
  var changes = false;
  var equalities = []; // Stack of indices where equalities are found.
  var equalitiesLength = 0; // Keeping our own length var is faster in JS.
  /** @type {?string} */
  var lastEquality = null;
  // Always equal to diffs[equalities[equalitiesLength - 1]][1]
  var pointer = 0; // Index of current position.
  // Is there an insertion operation before the last equality.
  var pre_ins = false;
  // Is there a deletion operation before the last equality.
  var pre_del = false;
  // Is there an insertion operation after the last equality.
  var post_ins = false;
  // Is there a deletion operation after the last equality.
  var post_del = false;
  while (pointer < diffs.length) {
    if (diffs[pointer][0] == DIFF_EQUAL) {
      // Equality found.
      if (
        diffs[pointer][1].length < this.Diff_EditCost &&
        (post_ins || post_del)
      ) {
        // Candidate found.
        equalities[equalitiesLength++] = pointer;
        pre_ins = post_ins;
        pre_del = post_del;
        lastEquality = diffs[pointer][1];
      } else {
        // Not a candidate, and can never become one.
        equalitiesLength = 0;
        lastEquality = null;
      }
      post_ins = post_del = false;
    } else {
      // An insertion or deletion.
      if (diffs[pointer][0] == DIFF_DELETE) {
        post_del = true;
      } else {
        post_ins = true;
      }
      /*
       * Five types to be split:
       * <ins>A</ins><del>B</del>XY<ins>C</ins><del>D</del>
       * <ins>A</ins>X<ins>C</ins><del>D</del>
       * <ins>A</ins><del>B</del>X<ins>C</ins>
       * <ins>A</del>X<ins>C</ins><del>D</del>
       * <ins>A</ins><del>B</del>X<del>C</del>
       */
      if (
        lastEquality &&
        ((pre_ins && pre_del && post_ins && post_del) ||
          (lastEquality.length < this.Diff_EditCost / 2 &&
            pre_ins + pre_del + post_ins + post_del == 3))
      ) {
        // Duplicate record.
        diffs.splice(
          equalities[equalitiesLength - 1],
          0,
          new diff_match_patch.Diff(DIFF_DELETE, lastEquality),
        );
        // Change second copy to insert.
        diffs[equalities[equalitiesLength - 1] + 1][0] = DIFF_INSERT;
        equalitiesLength--; // Throw away the equality we just deleted;
        lastEquality = null;
        if (pre_ins && pre_del) {
          // No changes made which could affect previous entry, keep going.
          post_ins = post_del = true;
          equalitiesLength = 0;
        } else {
          equalitiesLength--; // Throw away the previous equality.
          pointer =
            equalitiesLength > 0 ? equalities[equalitiesLength - 1] : -1;
          post_ins = post_del = false;
        }
        changes = true;
      }
    }
    pointer++;
  }

  if (changes) {
    this.diff_cleanupMerge(diffs);
  }
};

/**
 * Reorder and merge like edit sections.  Merge equalities.
 * Any edit section can move as long as it doesn't cross an equality.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 */
diff_match_patch.prototype.diff_cleanupMerge = function (diffs) {
  // Add a dummy entry at the end.
  diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, ""));
  var pointer = 0;
  var count_delete = 0;
  var count_insert = 0;
  var text_delete = "";
  var text_insert = "";
  var commonlength;
  while (pointer < diffs.length) {
    switch (diffs[pointer][0]) {
      case DIFF_INSERT:
        count_insert++;
        text_insert += diffs[pointer][1];
        pointer++;
        break;
      case DIFF_DELETE:
        count_delete++;
        text_delete += diffs[pointer][1];
        pointer++;
        break;
      case DIFF_EQUAL:
        // Upon reaching an equality, check for prior redundancies.
        if (count_delete + count_insert > 1) {
          if (count_delete !== 0 && count_insert !== 0) {
            // Factor out any common prefixies.
            commonlength = this.diff_commonPrefix(text_insert, text_delete);
            if (commonlength !== 0) {
              if (
                pointer - count_delete - count_insert > 0 &&
                diffs[pointer - count_delete - count_insert - 1][0] ==
                  DIFF_EQUAL
              ) {
                diffs[pointer - count_delete - count_insert - 1][1] +=
                  text_insert.substring(0, commonlength);
              } else {
                diffs.splice(
                  0,
                  0,
                  new diff_match_patch.Diff(
                    DIFF_EQUAL,
                    text_insert.substring(0, commonlength),
                  ),
                );
                pointer++;
              }
              text_insert = text_insert.substring(commonlength);
              text_delete = text_delete.substring(commonlength);
            }
            // Factor out any common suffixies.
            commonlength = this.diff_commonSuffix(text_insert, text_delete);
            if (commonlength !== 0) {
              diffs[pointer][1] =
                text_insert.substring(text_insert.length - commonlength) +
                diffs[pointer][1];
              text_insert = text_insert.substring(
                0,
                text_insert.length - commonlength,
              );
              text_delete = text_delete.substring(
                0,
                text_delete.length - commonlength,
              );
            }
          }
          // Delete the offending records and add the merged ones.
          pointer -= count_delete + count_insert;
          diffs.splice(pointer, count_delete + count_insert);
          if (text_delete.length) {
            diffs.splice(
              pointer,
              0,
              new diff_match_patch.Diff(DIFF_DELETE, text_delete),
            );
            pointer++;
          }
          if (text_insert.length) {
            diffs.splice(
              pointer,
              0,
              new diff_match_patch.Diff(DIFF_INSERT, text_insert),
            );
            pointer++;
          }
          pointer++;
        } else if (pointer !== 0 && diffs[pointer - 1][0] == DIFF_EQUAL) {
          // Merge this equality with the previous one.
          diffs[pointer - 1][1] += diffs[pointer][1];
          diffs.splice(pointer, 1);
        } else {
          pointer++;
        }
        count_insert = 0;
        count_delete = 0;
        text_delete = "";
        text_insert = "";
        break;
    }
  }
  if (diffs[diffs.length - 1][1] === "") {
    diffs.pop(); // Remove the dummy entry at the end.
  }

  // Second pass: look for single edits surrounded on both sides by equalities
  // which can be shifted sideways to eliminate an equality.
  // e.g: A<ins>BA</ins>C -> <ins>AB</ins>AC
  var changes = false;
  pointer = 1;
  // Intentionally ignore the first and last element (don't need checking).
  while (pointer < diffs.length - 1) {
    if (
      diffs[pointer - 1][0] == DIFF_EQUAL &&
      diffs[pointer + 1][0] == DIFF_EQUAL
    ) {
      // This is a single edit surrounded by equalities.
      if (
        diffs[pointer][1].substring(
          diffs[pointer][1].length - diffs[pointer - 1][1].length,
        ) == diffs[pointer - 1][1]
      ) {
        // Shift the edit over the previous equality.
        diffs[pointer][1] =
          diffs[pointer - 1][1] +
          diffs[pointer][1].substring(
            0,
            diffs[pointer][1].length - diffs[pointer - 1][1].length,
          );
        diffs[pointer + 1][1] = diffs[pointer - 1][1] + diffs[pointer + 1][1];
        diffs.splice(pointer - 1, 1);
        changes = true;
      } else if (
        diffs[pointer][1].substring(0, diffs[pointer + 1][1].length) ==
        diffs[pointer + 1][1]
      ) {
        // Shift the edit over the next equality.
        diffs[pointer - 1][1] += diffs[pointer + 1][1];
        diffs[pointer][1] =
          diffs[pointer][1].substring(diffs[pointer + 1][1].length) +
          diffs[pointer + 1][1];
        diffs.splice(pointer + 1, 1);
        changes = true;
      }
    }
    pointer++;
  }
  // If shifts were made, the diff needs reordering and another shift sweep.
  if (changes) {
    this.diff_cleanupMerge(diffs);
  }
};

/**
 * loc is a location in text1, compute and return the equivalent location in
 * text2.
 * e.g. 'The cat' vs 'The big cat', 1->1, 5->8
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @param {number} loc Location within text1.
 * @return {number} Location within text2.
 */
diff_match_patch.prototype.diff_xIndex = function (diffs, loc) {
  var chars1 = 0;
  var chars2 = 0;
  var last_chars1 = 0;
  var last_chars2 = 0;
  var x;
  for (x = 0; x < diffs.length; x++) {
    if (diffs[x][0] !== DIFF_INSERT) {
      // Equality or deletion.
      chars1 += diffs[x][1].length;
    }
    if (diffs[x][0] !== DIFF_DELETE) {
      // Equality or insertion.
      chars2 += diffs[x][1].length;
    }
    if (chars1 > loc) {
      // Overshot the location.
      break;
    }
    last_chars1 = chars1;
    last_chars2 = chars2;
  }
  // Was the location was deleted?
  if (diffs.length != x && diffs[x][0] === DIFF_DELETE) {
    return last_chars2;
  }
  // Add the remaining character length.
  return last_chars2 + (loc - last_chars1);
};

/**
 * Convert a diff array into a pretty HTML report.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @return {string} HTML representation.
 */
diff_match_patch.prototype.diff_prettyHtml = function (diffs) {
  var html = [];
  var pattern_amp = /&/g;
  var pattern_lt = /</g;
  var pattern_gt = />/g;
  var pattern_para = /\n/g;
  for (var x = 0; x < diffs.length; x++) {
    var op = diffs[x][0]; // Operation (insert, delete, equal)
    var data = diffs[x][1]; // Text of change.
    var text = data
      .replace(pattern_amp, "&amp;")
      .replace(pattern_lt, "&lt;")
      .replace(pattern_gt, "&gt;")
      .replace(pattern_para, "&para;<br>");
    switch (op) {
      case DIFF_INSERT:
        html[x] = '<ins style="background:#e6ffe6;">' + text + "</ins>";
        break;
      case DIFF_DELETE:
        html[x] = '<del style="background:#ffe6e6;">' + text + "</del>";
        break;
      case DIFF_EQUAL:
        html[x] = "<span>" + text + "</span>";
        break;
    }
  }
  return html.join("");
};

/**
 * Compute and return the source text (all equalities and deletions).
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @return {string} Source text.
 */
diff_match_patch.prototype.diff_text1 = function (diffs) {
  var text = [];
  for (var x = 0; x < diffs.length; x++) {
    if (diffs[x][0] !== DIFF_INSERT) {
      text[x] = diffs[x][1];
    }
  }
  return text.join("");
};

/**
 * Compute and return the destination text (all equalities and insertions).
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @return {string} Destination text.
 */
diff_match_patch.prototype.diff_text2 = function (diffs) {
  var text = [];
  for (var x = 0; x < diffs.length; x++) {
    if (diffs[x][0] !== DIFF_DELETE) {
      text[x] = diffs[x][1];
    }
  }
  return text.join("");
};

/**
 * Compute the Levenshtein distance; the number of inserted, deleted or
 * substituted characters.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @return {number} Number of changes.
 */
diff_match_patch.prototype.diff_levenshtein = function (diffs) {
  var levenshtein = 0;
  var insertions = 0;
  var deletions = 0;
  for (var x = 0; x < diffs.length; x++) {
    var op = diffs[x][0];
    var data = diffs[x][1];
    switch (op) {
      case DIFF_INSERT:
        insertions += data.length;
        break;
      case DIFF_DELETE:
        deletions += data.length;
        break;
      case DIFF_EQUAL:
        // A deletion and an insertion is one substitution.
        levenshtein += Math.max(insertions, deletions);
        insertions = 0;
        deletions = 0;
        break;
    }
  }
  levenshtein += Math.max(insertions, deletions);
  return levenshtein;
};

/**
 * Crush the diff into an encoded string which describes the operations
 * required to transform text1 into text2.
 * E.g. =3\t-2\t+ing  -> Keep 3 chars, delete 2 chars, insert 'ing'.
 * Operations are tab-separated.  Inserted text is escaped using %xx notation.
 * @param {!Array.<!diff_match_patch.Diff>} diffs Array of diff tuples.
 * @return {string} Delta text.
 */
diff_match_patch.prototype.diff_toDelta = function (diffs) {
  var text = [];
  for (var x = 0; x < diffs.length; x++) {
    switch (diffs[x][0]) {
      case DIFF_INSERT:
        text[x] = "+" + encodeURI(diffs[x][1]);
        break;
      case DIFF_DELETE:
        text[x] = "-" + diffs[x][1].length;
        break;
      case DIFF_EQUAL:
        text[x] = "=" + diffs[x][1].length;
        break;
    }
  }
  return text.join("\t").replace(/%20/g, " ");
};

/**
 * Given the original text1, and an encoded string which describes the
 * operations required to transform text1 into text2, compute the full diff.
 * @param {string} text1 Source string for the diff.
 * @param {string} delta Delta text.
 * @return {!Array.<!diff_match_patch.Diff>} Array of diff tuples.
 * @throws {!Error} If invalid input.
 */
diff_match_patch.prototype.diff_fromDelta = function (text1, delta) {
  var diffs = [];
  var diffsLength = 0; // Keeping our own length var is faster in JS.
  var pointer = 0; // Cursor in text1
  var tokens = delta.split(/\t/g);
  for (var x = 0; x < tokens.length; x++) {
    // Each token begins with a one character parameter which specifies the
    // operation of this token (delete, insert, equality).
    var param = tokens[x].substring(1);
    switch (tokens[x].charAt(0)) {
      case "+":
        try {
          diffs[diffsLength++] = new diff_match_patch.Diff(
            DIFF_INSERT,
            decodeURI(param),
          );
        } catch (ex) {
          // Malformed URI sequence.
          throw new Error("Illegal escape in diff_fromDelta: " + param);
        }
        break;
      case "-":
      // Fall through.
      case "=":
        var n = parseInt(param, 10);
        if (isNaN(n) || n < 0) {
          throw new Error("Invalid number in diff_fromDelta: " + param);
        }
        var text = text1.substring(pointer, (pointer += n));
        if (tokens[x].charAt(0) == "=") {
          diffs[diffsLength++] = new diff_match_patch.Diff(DIFF_EQUAL, text);
        } else {
          diffs[diffsLength++] = new diff_match_patch.Diff(DIFF_DELETE, text);
        }
        break;
      default:
        // Blank tokens are ok (from a trailing \t).
        // Anything else is an error.
        if (tokens[x]) {
          throw new Error(
            "Invalid diff operation in diff_fromDelta: " + tokens[x],
          );
        }
    }
  }
  if (pointer != text1.length) {
    throw new Error(
      "Delta length (" +
        pointer +
        ") does not equal source text length (" +
        text1.length +
        ").",
    );
  }
  return diffs;
};

//  MATCH FUNCTIONS

/**
 * Locate the best instance of 'pattern' in 'text' near 'loc'.
 * @param {string} text The text to search.
 * @param {string} pattern The pattern to search for.
 * @param {number} loc The location to search around.
 * @return {number} Best match index or -1.
 */
diff_match_patch.prototype.match_main = function (text, pattern, loc) {
  // Check for null inputs.
  if (text == null || pattern == null || loc == null) {
    throw new Error("Null input. (match_main)");
  }

  loc = Math.max(0, Math.min(loc, text.length));
  if (text == pattern) {
    // Shortcut (potentially not guaranteed by the algorithm)
    return 0;
  } else if (!text.length) {
    // Nothing to match.
    return -1;
  } else if (text.substring(loc, loc + pattern.length) == pattern) {
    // Perfect match at the perfect spot!  (Includes case of null pattern)
    return loc;
  } else {
    // Do a fuzzy compare.
    return this.match_bitap_(text, pattern, loc);
  }
};

/**
 * Locate the best instance of 'pattern' in 'text' near 'loc' using the
 * Bitap algorithm.
 * @param {string} text The text to search.
 * @param {string} pattern The pattern to search for.
 * @param {number} loc The location to search around.
 * @return {number} Best match index or -1.
 * @private
 */
diff_match_patch.prototype.match_bitap_ = function (text, pattern, loc) {
  if (pattern.length > this.Match_MaxBits) {
    throw new Error("Pattern too long for this browser.");
  }

  // Initialise the alphabet.
  var s = this.match_alphabet_(pattern);

  var dmp = this; // 'this' becomes 'window' in a closure.

  /**
   * Compute and return the score for a match with e errors and x location.
   * Accesses loc and pattern through being a closure.
   * @param {number} e Number of errors in match.
   * @param {number} x Location of match.
   * @return {number} Overall score for match (0.0 = good, 1.0 = bad).
   * @private
   */
  function match_bitapScore_(e, x) {
    var accuracy = e / pattern.length;
    var proximity = Math.abs(loc - x);
    if (!dmp.Match_Distance) {
      // Dodge divide by zero error.
      return proximity ? 1.0 : accuracy;
    }
    return accuracy + proximity / dmp.Match_Distance;
  }

  // Highest score beyond which we give up.
  var score_threshold = this.Match_Threshold;
  // Is there a nearby exact match? (speedup)
  var best_loc = text.indexOf(pattern, loc);
  if (best_loc != -1) {
    score_threshold = Math.min(match_bitapScore_(0, best_loc), score_threshold);
    // What about in the other direction? (speedup)
    best_loc = text.lastIndexOf(pattern, loc + pattern.length);
    if (best_loc != -1) {
      score_threshold = Math.min(
        match_bitapScore_(0, best_loc),
        score_threshold,
      );
    }
  }

  // Initialise the bit arrays.
  var matchmask = 1 << (pattern.length - 1);
  best_loc = -1;

  var bin_min, bin_mid;
  var bin_max = pattern.length + text.length;
  var last_rd;
  for (var d = 0; d < pattern.length; d++) {
    // Scan for the best match; each iteration allows for one more error.
    // Run a binary search to determine how far from 'loc' we can stray at this
    // error level.
    bin_min = 0;
    bin_mid = bin_max;
    while (bin_min < bin_mid) {
      if (match_bitapScore_(d, loc + bin_mid) <= score_threshold) {
        bin_min = bin_mid;
      } else {
        bin_max = bin_mid;
      }
      bin_mid = Math.floor((bin_max - bin_min) / 2 + bin_min);
    }
    // Use the result from this iteration as the maximum for the next.
    bin_max = bin_mid;
    var start = Math.max(1, loc - bin_mid + 1);
    var finish = Math.min(loc + bin_mid, text.length) + pattern.length;

    var rd = Array(finish + 2);
    rd[finish + 1] = (1 << d) - 1;
    for (var j = finish; j >= start; j--) {
      // The alphabet (s) is a sparse hash, so the following line generates
      // warnings.
      var charMatch = s[text.charAt(j - 1)];
      if (d === 0) {
        // First pass: exact match.
        rd[j] = ((rd[j + 1] << 1) | 1) & charMatch;
      } else {
        // Subsequent passes: fuzzy match.
        rd[j] =
          (((rd[j + 1] << 1) | 1) & charMatch) |
          (((last_rd[j + 1] | last_rd[j]) << 1) | 1) |
          last_rd[j + 1];
      }
      if (rd[j] & matchmask) {
        var score = match_bitapScore_(d, j - 1);
        // This match will almost certainly be better than any existing match.
        // But check anyway.
        if (score <= score_threshold) {
          // Told you so.
          score_threshold = score;
          best_loc = j - 1;
          if (best_loc > loc) {
            // When passing loc, don't exceed our current distance from loc.
            start = Math.max(1, 2 * loc - best_loc);
          } else {
            // Already passed loc, downhill from here on in.
            break;
          }
        }
      }
    }
    // No hope for a (better) match at greater error levels.
    if (match_bitapScore_(d + 1, loc) > score_threshold) {
      break;
    }
    last_rd = rd;
  }
  return best_loc;
};

/**
 * Initialise the alphabet for the Bitap algorithm.
 * @param {string} pattern The text to encode.
 * @return {!Object} Hash of character locations.
 * @private
 */
diff_match_patch.prototype.match_alphabet_ = function (pattern) {
  var s = {};
  for (var i = 0; i < pattern.length; i++) {
    s[pattern.charAt(i)] = 0;
  }
  for (var i = 0; i < pattern.length; i++) {
    s[pattern.charAt(i)] |= 1 << (pattern.length - i - 1);
  }
  return s;
};

//  PATCH FUNCTIONS

/**
 * Increase the context until it is unique,
 * but don't let the pattern expand beyond Match_MaxBits.
 * @param {!diff_match_patch.patch_obj} patch The patch to grow.
 * @param {string} text Source text.
 * @private
 */
diff_match_patch.prototype.patch_addContext_ = function (patch, text) {
  if (text.length == 0) {
    return;
  }
  if (patch.start2 === null) {
    throw Error("patch not initialized");
  }
  var pattern = text.substring(patch.start2, patch.start2 + patch.length1);
  var padding = 0;

  // Look for the first and last matches of pattern in text.  If two different
  // matches are found, increase the pattern length.
  while (
    text.indexOf(pattern) != text.lastIndexOf(pattern) &&
    pattern.length < this.Match_MaxBits - this.Patch_Margin - this.Patch_Margin
  ) {
    padding += this.Patch_Margin;
    pattern = text.substring(
      patch.start2 - padding,
      patch.start2 + patch.length1 + padding,
    );
  }
  // Add one chunk for good luck.
  padding += this.Patch_Margin;

  // Add the prefix.
  var prefix = text.substring(patch.start2 - padding, patch.start2);
  if (prefix) {
    patch.diffs.unshift(new diff_match_patch.Diff(DIFF_EQUAL, prefix));
  }
  // Add the suffix.
  var suffix = text.substring(
    patch.start2 + patch.length1,
    patch.start2 + patch.length1 + padding,
  );
  if (suffix) {
    patch.diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, suffix));
  }

  // Roll back the start points.
  patch.start1 -= prefix.length;
  patch.start2 -= prefix.length;
  // Extend the lengths.
  patch.length1 += prefix.length + suffix.length;
  patch.length2 += prefix.length + suffix.length;
};

/**
 * Compute a list of patches to turn text1 into text2.
 * Use diffs if provided, otherwise compute it ourselves.
 * There are four ways to call this function, depending on what data is
 * available to the caller:
 * Method 1:
 * a = text1, b = text2
 * Method 2:
 * a = diffs
 * Method 3 (optimal):
 * a = text1, b = diffs
 * Method 4 (deprecated, use method 3):
 * a = text1, b = text2, c = diffs
 *
 * @param {string|!Array.<!diff_match_patch.Diff>} a text1 (methods 1,3,4) or
 * Array of diff tuples for text1 to text2 (method 2).
 * @param {string|!Array.<!diff_match_patch.Diff>=} opt_b text2 (methods 1,4) or
 * Array of diff tuples for text1 to text2 (method 3) or undefined (method 2).
 * @param {string|!Array.<!diff_match_patch.Diff>=} opt_c Array of diff tuples
 * for text1 to text2 (method 4) or undefined (methods 1,2,3).
 * @return {!Array.<!diff_match_patch.patch_obj>} Array of Patch objects.
 */
diff_match_patch.prototype.patch_make = function (a, opt_b, opt_c) {
  var text1, diffs;
  if (
    typeof a == "string" &&
    typeof opt_b == "string" &&
    typeof opt_c == "undefined"
  ) {
    // Method 1: text1, text2
    // Compute diffs from text1 and text2.
    text1 = /** @type {string} */ (a);
    diffs = this.diff_main(text1, /** @type {string} */ (opt_b), true);
    if (diffs.length > 2) {
      this.diff_cleanupSemantic(diffs);
      this.diff_cleanupEfficiency(diffs);
    }
  } else if (
    a &&
    typeof a == "object" &&
    typeof opt_b == "undefined" &&
    typeof opt_c == "undefined"
  ) {
    // Method 2: diffs
    // Compute text1 from diffs.
    diffs = /** @type {!Array.<!diff_match_patch.Diff>} */ (a);
    text1 = this.diff_text1(diffs);
  } else if (
    typeof a == "string" &&
    opt_b &&
    typeof opt_b == "object" &&
    typeof opt_c == "undefined"
  ) {
    // Method 3: text1, diffs
    text1 = /** @type {string} */ (a);
    diffs = /** @type {!Array.<!diff_match_patch.Diff>} */ (opt_b);
  } else if (
    typeof a == "string" &&
    typeof opt_b == "string" &&
    opt_c &&
    typeof opt_c == "object"
  ) {
    // Method 4: text1, text2, diffs
    // text2 is not used.
    text1 = /** @type {string} */ (a);
    diffs = /** @type {!Array.<!diff_match_patch.Diff>} */ (opt_c);
  } else {
    throw new Error("Unknown call format to patch_make.");
  }

  if (diffs.length === 0) {
    return []; // Get rid of the null case.
  }
  var patches = [];
  var patch = new diff_match_patch.patch_obj();
  var patchDiffLength = 0; // Keeping our own length var is faster in JS.
  var char_count1 = 0; // Number of characters into the text1 string.
  var char_count2 = 0; // Number of characters into the text2 string.
  // Start with text1 (prepatch_text) and apply the diffs until we arrive at
  // text2 (postpatch_text).  We recreate the patches one by one to determine
  // context info.
  var prepatch_text = text1;
  var postpatch_text = text1;
  for (var x = 0; x < diffs.length; x++) {
    var diff_type = diffs[x][0];
    var diff_text = diffs[x][1];

    if (!patchDiffLength && diff_type !== DIFF_EQUAL) {
      // A new patch starts here.
      patch.start1 = char_count1;
      patch.start2 = char_count2;
    }

    switch (diff_type) {
      case DIFF_INSERT:
        patch.diffs[patchDiffLength++] = diffs[x];
        patch.length2 += diff_text.length;
        postpatch_text =
          postpatch_text.substring(0, char_count2) +
          diff_text +
          postpatch_text.substring(char_count2);
        break;
      case DIFF_DELETE:
        patch.length1 += diff_text.length;
        patch.diffs[patchDiffLength++] = diffs[x];
        postpatch_text =
          postpatch_text.substring(0, char_count2) +
          postpatch_text.substring(char_count2 + diff_text.length);
        break;
      case DIFF_EQUAL:
        if (
          diff_text.length <= 2 * this.Patch_Margin &&
          patchDiffLength &&
          diffs.length != x + 1
        ) {
          // Small equality inside a patch.
          patch.diffs[patchDiffLength++] = diffs[x];
          patch.length1 += diff_text.length;
          patch.length2 += diff_text.length;
        } else if (diff_text.length >= 2 * this.Patch_Margin) {
          // Time for a new patch.
          if (patchDiffLength) {
            this.patch_addContext_(patch, prepatch_text);
            patches.push(patch);
            patch = new diff_match_patch.patch_obj();
            patchDiffLength = 0;
            // Unlike Unidiff, our patch lists have a rolling context.
            // https://github.com/google/diff-match-patch/wiki/Unidiff
            // Update prepatch text & pos to reflect the application of the
            // just completed patch.
            prepatch_text = postpatch_text;
            char_count1 = char_count2;
          }
        }
        break;
    }

    // Update the current character count.
    if (diff_type !== DIFF_INSERT) {
      char_count1 += diff_text.length;
    }
    if (diff_type !== DIFF_DELETE) {
      char_count2 += diff_text.length;
    }
  }
  // Pick up the leftover patch if not empty.
  if (patchDiffLength) {
    this.patch_addContext_(patch, prepatch_text);
    patches.push(patch);
  }

  return patches;
};

/**
 * Given an array of patches, return another array that is identical.
 * @param {!Array.<!diff_match_patch.patch_obj>} patches Array of Patch objects.
 * @return {!Array.<!diff_match_patch.patch_obj>} Array of Patch objects.
 */
diff_match_patch.prototype.patch_deepCopy = function (patches) {
  // Making deep copies is hard in JavaScript.
  var patchesCopy = [];
  for (var x = 0; x < patches.length; x++) {
    var patch = patches[x];
    var patchCopy = new diff_match_patch.patch_obj();
    patchCopy.diffs = [];
    for (var y = 0; y < patch.diffs.length; y++) {
      patchCopy.diffs[y] = new diff_match_patch.Diff(
        patch.diffs[y][0],
        patch.diffs[y][1],
      );
    }
    patchCopy.start1 = patch.start1;
    patchCopy.start2 = patch.start2;
    patchCopy.length1 = patch.length1;
    patchCopy.length2 = patch.length2;
    patchesCopy[x] = patchCopy;
  }
  return patchesCopy;
};

/**
 * Merge a set of patches onto the text.  Return a patched text, as well
 * as a list of true/false values indicating which patches were applied.
 * @param {!Array.<!diff_match_patch.patch_obj>} patches Array of Patch objects.
 * @param {string} text Old text.
 * @return {!Array.<string|!Array.<boolean>>} Two element Array, containing the
 *      new text and an array of boolean values.
 */
diff_match_patch.prototype.patch_apply = function (patches, text) {
  if (patches.length == 0) {
    return [text, []];
  }

  // Deep copy the patches so that no changes are made to originals.
  patches = this.patch_deepCopy(patches);

  var nullPadding = this.patch_addPadding(patches);
  text = nullPadding + text + nullPadding;

  this.patch_splitMax(patches);
  // delta keeps track of the offset between the expected and actual location
  // of the previous patch.  If there are patches expected at positions 10 and
  // 20, but the first patch was found at 12, delta is 2 and the second patch
  // has an effective expected position of 22.
  var delta = 0;
  var results = [];
  for (var x = 0; x < patches.length; x++) {
    var expected_loc = patches[x].start2 + delta;
    var text1 = this.diff_text1(patches[x].diffs);
    var start_loc;
    var end_loc = -1;
    if (text1.length > this.Match_MaxBits) {
      // patch_splitMax will only provide an oversized pattern in the case of
      // a monster delete.
      start_loc = this.match_main(
        text,
        text1.substring(0, this.Match_MaxBits),
        expected_loc,
      );
      if (start_loc != -1) {
        end_loc = this.match_main(
          text,
          text1.substring(text1.length - this.Match_MaxBits),
          expected_loc + text1.length - this.Match_MaxBits,
        );
        if (end_loc == -1 || start_loc >= end_loc) {
          // Can't find valid trailing context.  Drop this patch.
          start_loc = -1;
        }
      }
    } else {
      start_loc = this.match_main(text, text1, expected_loc);
    }
    if (start_loc == -1) {
      // No match found.  :(
      results[x] = false;
      // Subtract the delta for this failed patch from subsequent patches.
      delta -= patches[x].length2 - patches[x].length1;
    } else {
      // Found a match.  :)
      results[x] = true;
      delta = start_loc - expected_loc;
      var text2;
      if (end_loc == -1) {
        text2 = text.substring(start_loc, start_loc + text1.length);
      } else {
        text2 = text.substring(start_loc, end_loc + this.Match_MaxBits);
      }
      if (text1 == text2) {
        // Perfect match, just shove the replacement text in.
        text =
          text.substring(0, start_loc) +
          this.diff_text2(patches[x].diffs) +
          text.substring(start_loc + text1.length);
      } else {
        // Imperfect match.  Run a diff to get a framework of equivalent
        // indices.
        var diffs = this.diff_main(text1, text2, false);
        if (
          text1.length > this.Match_MaxBits &&
          this.diff_levenshtein(diffs) / text1.length >
            this.Patch_DeleteThreshold
        ) {
          // The end points match, but the content is unacceptably bad.
          results[x] = false;
        } else {
          this.diff_cleanupSemanticLossless(diffs);
          var index1 = 0;
          var index2;
          for (var y = 0; y < patches[x].diffs.length; y++) {
            var mod = patches[x].diffs[y];
            if (mod[0] !== DIFF_EQUAL) {
              index2 = this.diff_xIndex(diffs, index1);
            }
            if (mod[0] === DIFF_INSERT) {
              // Insertion
              text =
                text.substring(0, start_loc + index2) +
                mod[1] +
                text.substring(start_loc + index2);
            } else if (mod[0] === DIFF_DELETE) {
              // Deletion
              text =
                text.substring(0, start_loc + index2) +
                text.substring(
                  start_loc + this.diff_xIndex(diffs, index1 + mod[1].length),
                );
            }
            if (mod[0] !== DIFF_DELETE) {
              index1 += mod[1].length;
            }
          }
        }
      }
    }
  }
  // Strip the padding off.
  text = text.substring(nullPadding.length, text.length - nullPadding.length);
  return [text, results];
};

/**
 * Add some padding on text start and end so that edges can match something.
 * Intended to be called only from within patch_apply.
 * @param {!Array.<!diff_match_patch.patch_obj>} patches Array of Patch objects.
 * @return {string} The padding string added to each side.
 */
diff_match_patch.prototype.patch_addPadding = function (patches) {
  var paddingLength = this.Patch_Margin;
  var nullPadding = "";
  for (var x = 1; x <= paddingLength; x++) {
    nullPadding += String.fromCharCode(x);
  }

  // Bump all the patches forward.
  for (var x = 0; x < patches.length; x++) {
    patches[x].start1 += paddingLength;
    patches[x].start2 += paddingLength;
  }

  // Add some padding on start of first diff.
  var patch = patches[0];
  var diffs = patch.diffs;
  if (diffs.length == 0 || diffs[0][0] != DIFF_EQUAL) {
    // Add nullPadding equality.
    diffs.unshift(new diff_match_patch.Diff(DIFF_EQUAL, nullPadding));
    patch.start1 -= paddingLength; // Should be 0.
    patch.start2 -= paddingLength; // Should be 0.
    patch.length1 += paddingLength;
    patch.length2 += paddingLength;
  } else if (paddingLength > diffs[0][1].length) {
    // Grow first equality.
    var extraLength = paddingLength - diffs[0][1].length;
    diffs[0][1] = nullPadding.substring(diffs[0][1].length) + diffs[0][1];
    patch.start1 -= extraLength;
    patch.start2 -= extraLength;
    patch.length1 += extraLength;
    patch.length2 += extraLength;
  }

  // Add some padding on end of last diff.
  patch = patches[patches.length - 1];
  diffs = patch.diffs;
  if (diffs.length == 0 || diffs[diffs.length - 1][0] != DIFF_EQUAL) {
    // Add nullPadding equality.
    diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, nullPadding));
    patch.length1 += paddingLength;
    patch.length2 += paddingLength;
  } else if (paddingLength > diffs[diffs.length - 1][1].length) {
    // Grow last equality.
    var extraLength = paddingLength - diffs[diffs.length - 1][1].length;
    diffs[diffs.length - 1][1] += nullPadding.substring(0, extraLength);
    patch.length1 += extraLength;
    patch.length2 += extraLength;
  }

  return nullPadding;
};

/**
 * Look through the patches and break up any which are longer than the maximum
 * limit of the match algorithm.
 * Intended to be called only from within patch_apply.
 * @param {!Array.<!diff_match_patch.patch_obj>} patches Array of Patch objects.
 */
diff_match_patch.prototype.patch_splitMax = function (patches) {
  var patch_size = this.Match_MaxBits;
  for (var x = 0; x < patches.length; x++) {
    if (patches[x].length1 <= patch_size) {
      continue;
    }
    var bigpatch = patches[x];
    // Remove the big old patch.
    patches.splice(x--, 1);
    var start1 = bigpatch.start1;
    var start2 = bigpatch.start2;
    var precontext = "";
    while (bigpatch.diffs.length !== 0) {
      // Create one of several smaller patches.
      var patch = new diff_match_patch.patch_obj();
      var empty = true;
      patch.start1 = start1 - precontext.length;
      patch.start2 = start2 - precontext.length;
      if (precontext !== "") {
        patch.length1 = patch.length2 = precontext.length;
        patch.diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, precontext));
      }
      while (
        bigpatch.diffs.length !== 0 &&
        patch.length1 < patch_size - this.Patch_Margin
      ) {
        var diff_type = bigpatch.diffs[0][0];
        var diff_text = bigpatch.diffs[0][1];
        if (diff_type === DIFF_INSERT) {
          // Insertions are harmless.
          patch.length2 += diff_text.length;
          start2 += diff_text.length;
          patch.diffs.push(bigpatch.diffs.shift());
          empty = false;
        } else if (
          diff_type === DIFF_DELETE &&
          patch.diffs.length == 1 &&
          patch.diffs[0][0] == DIFF_EQUAL &&
          diff_text.length > 2 * patch_size
        ) {
          // This is a large deletion.  Let it pass in one chunk.
          patch.length1 += diff_text.length;
          start1 += diff_text.length;
          empty = false;
          patch.diffs.push(new diff_match_patch.Diff(diff_type, diff_text));
          bigpatch.diffs.shift();
        } else {
          // Deletion or equality.  Only take as much as we can stomach.
          diff_text = diff_text.substring(
            0,
            patch_size - patch.length1 - this.Patch_Margin,
          );
          patch.length1 += diff_text.length;
          start1 += diff_text.length;
          if (diff_type === DIFF_EQUAL) {
            patch.length2 += diff_text.length;
            start2 += diff_text.length;
          } else {
            empty = false;
          }
          patch.diffs.push(new diff_match_patch.Diff(diff_type, diff_text));
          if (diff_text == bigpatch.diffs[0][1]) {
            bigpatch.diffs.shift();
          } else {
            bigpatch.diffs[0][1] = bigpatch.diffs[0][1].substring(
              diff_text.length,
            );
          }
        }
      }
      // Compute the head context for the next patch.
      precontext = this.diff_text2(patch.diffs);
      precontext = precontext.substring(precontext.length - this.Patch_Margin);
      // Append the end context for this patch.
      var postcontext = this.diff_text1(bigpatch.diffs).substring(
        0,
        this.Patch_Margin,
      );
      if (postcontext !== "") {
        patch.length1 += postcontext.length;
        patch.length2 += postcontext.length;
        if (
          patch.diffs.length !== 0 &&
          patch.diffs[patch.diffs.length - 1][0] === DIFF_EQUAL
        ) {
          patch.diffs[patch.diffs.length - 1][1] += postcontext;
        } else {
          patch.diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, postcontext));
        }
      }
      if (!empty) {
        patches.splice(++x, 0, patch);
      }
    }
  }
};

/**
 * Take a list of patches and return a textual representation.
 * @param {!Array.<!diff_match_patch.patch_obj>} patches Array of Patch objects.
 * @return {string} Text representation of patches.
 */
diff_match_patch.prototype.patch_toText = function (patches) {
  var text = [];
  for (var x = 0; x < patches.length; x++) {
    text[x] = patches[x];
  }
  return text.join("");
};

/**
 * Parse a textual representation of patches and return a list of Patch objects.
 * @param {string} textline Text representation of patches.
 * @return {!Array.<!diff_match_patch.patch_obj>} Array of Patch objects.
 * @throws {!Error} If invalid input.
 */
diff_match_patch.prototype.patch_fromText = function (textline) {
  var patches = [];
  if (!textline) {
    return patches;
  }
  var text = textline.split("\n");
  var textPointer = 0;
  var patchHeader = /^@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@$/;
  while (textPointer < text.length) {
    var m = text[textPointer].match(patchHeader);
    if (!m) {
      throw new Error("Invalid patch string: " + text[textPointer]);
    }
    var patch = new diff_match_patch.patch_obj();
    patches.push(patch);
    patch.start1 = parseInt(m[1], 10);
    if (m[2] === "") {
      patch.start1--;
      patch.length1 = 1;
    } else if (m[2] == "0") {
      patch.length1 = 0;
    } else {
      patch.start1--;
      patch.length1 = parseInt(m[2], 10);
    }

    patch.start2 = parseInt(m[3], 10);
    if (m[4] === "") {
      patch.start2--;
      patch.length2 = 1;
    } else if (m[4] == "0") {
      patch.length2 = 0;
    } else {
      patch.start2--;
      patch.length2 = parseInt(m[4], 10);
    }
    textPointer++;

    while (textPointer < text.length) {
      var sign = text[textPointer].charAt(0);
      try {
        var line = decodeURI(text[textPointer].substring(1));
      } catch (ex) {
        // Malformed URI sequence.
        throw new Error("Illegal escape in patch_fromText: " + line);
      }
      if (sign == "-") {
        // Deletion.
        patch.diffs.push(new diff_match_patch.Diff(DIFF_DELETE, line));
      } else if (sign == "+") {
        // Insertion.
        patch.diffs.push(new diff_match_patch.Diff(DIFF_INSERT, line));
      } else if (sign == " ") {
        // Minor equality.
        patch.diffs.push(new diff_match_patch.Diff(DIFF_EQUAL, line));
      } else if (sign == "@") {
        // Start of next patch.
        break;
      } else if (sign === "") {
        // Blank line?  Whatever.
      } else {
        // WTF?
        throw new Error('Invalid patch mode "' + sign + '" in: ' + line);
      }
      textPointer++;
    }
  }
  return patches;
};

/**
 * Class representing one patch operation.
 * @constructor
 */
diff_match_patch.patch_obj = function () {
  /** @type {!Array.<!diff_match_patch.Diff>} */
  this.diffs = [];
  /** @type {?number} */
  this.start1 = null;
  /** @type {?number} */
  this.start2 = null;
  /** @type {number} */
  this.length1 = 0;
  /** @type {number} */
  this.length2 = 0;
};

/**
 * Emulate GNU diff's format.
 * Header: @@ -382,8 +481,9 @@
 * Indices are printed as 1-based, not 0-based.
 * @return {string} The GNU diff string.
 */
diff_match_patch.patch_obj.prototype.toString = function () {
  var coords1, coords2;
  if (this.length1 === 0) {
    coords1 = this.start1 + ",0";
  } else if (this.length1 == 1) {
    coords1 = this.start1 + 1;
  } else {
    coords1 = this.start1 + 1 + "," + this.length1;
  }
  if (this.length2 === 0) {
    coords2 = this.start2 + ",0";
  } else if (this.length2 == 1) {
    coords2 = this.start2 + 1;
  } else {
    coords2 = this.start2 + 1 + "," + this.length2;
  }
  var text = ["@@ -" + coords1 + " +" + coords2 + " @@\n"];
  var op;
  // Escape the body of the patch with %xx notation.
  for (var x = 0; x < this.diffs.length; x++) {
    switch (this.diffs[x][0]) {
      case DIFF_INSERT:
        op = "+";
        break;
      case DIFF_DELETE:
        op = "-";
        break;
      case DIFF_EQUAL:
        op = " ";
        break;
    }
    text[x + 1] = op + encodeURI(this.diffs[x][1]) + "\n";
  }
  return text.join("").replace(/%20/g, " ");
};

// The following export code was added by @ForbesLindesay

const $ = (id) => document.getElementById(id),
  root = document.documentElement;

/* ---------- tiny dom + custom ui helpers ---------- */
function el(tag, cls, txt) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
}
function closeMenus() {
  document.querySelectorAll(".popmenu").forEach((p) => p.remove());
  document
    .querySelectorAll(".csel-menu.open")
    .forEach((m) => m.classList.remove("open"));
}
document.addEventListener("click", closeMenus);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenus();
});
// A fully custom dropdown — never the native OS <select> widget.
// Behaves like a form control: has a live .value and fires "change".
function Dropdown(options, initial) {
  const wrap = el("div", "csel"),
    btn = el("button", "csel-btn"),
    menu = el("div", "csel-menu");
  btn.type = "button";
  wrap.append(btn, menu);
  let opts = options,
    val = initial;
  function labelFor(v) {
    const o = opts.find((o) => o.value === v);
    return o ? o.label : "";
  }
  function paint() {
    btn.textContent = labelFor(val);
    menu.textContent = "";
    for (const o of opts) {
      const item = el(
        "div",
        "csel-opt" + (o.value === val ? " sel" : ""),
        o.label,
      );
      item.onclick = (e) => {
        e.stopPropagation();
        val = o.value;
        paint();
        closeMenus();
        wrap.dispatchEvent(new Event("change"));
      };
      menu.append(item);
    }
  }
  Object.defineProperty(wrap, "value", {
    get() {
      return val;
    },
    set(v) {
      val = v;
      paint();
    },
  });
  wrap.setOptions = (o) => {
    opts = o;
    paint();
  };
  btn.onclick = (e) => {
    e.stopPropagation();
    const open = menu.classList.contains("open");
    closeMenus();
    if (!open) menu.classList.add("open");
  };
  paint();
  return wrap;
}
// A floating popup menu anchored to a trigger button (used for the
// per-note "⋯" actions instead of an inline-expanding row).
function openMenu(anchor, build) {
  closeMenus();
  const pop = el("div", "popmenu");
  build(pop);
  document.body.append(pop);
  const r = anchor.getBoundingClientRect(),
    w = pop.offsetWidth,
    h = pop.offsetHeight;
  let left = r.right - w,
    top = r.bottom + 6;
  if (top + h > innerHeight - 8) top = Math.max(8, r.top - h - 6);
  left = Math.min(Math.max(8, left), innerWidth - w - 8);
  pop.style.left = left + "px";
  pop.style.top = top + "px";
  pop.addEventListener("click", (e) => e.stopPropagation());
  return pop;
}
function setSideOpen(open) {
  $("side").classList.toggle("open", open);
  $("menuBtn").textContent = open ? "✕" : "☰";
}

// Mount the custom dropdowns that replace the native <select>s in the
// share dialog (static placeholders live in the HTML as empty <span>s).
const shRoleEl = Dropdown(
  [
    { value: "edit", label: "Can edit" },
    { value: "comment", label: "Can comment" },
    { value: "view", label: "Can view" },
  ],
  "edit",
);
shRoleEl.id = "shRole";
$("shRole").replaceWith(shRoleEl);

const linkRoleEl = Dropdown(
  [
    { value: "", label: "Restricted" },
    { value: "view", label: "Anyone signed in can view" },
    { value: "comment", label: "Anyone signed in can comment" },
    { value: "edit", label: "Anyone signed in can edit" },
  ],
  "",
);
linkRoleEl.id = "linkRole";
$("linkRole").replaceWith(linkRoleEl);

const FONTS = [
  ["Cormorant Garamond", "Cormorant"],
  ["EB Garamond", "EB Garamond"],
  ["Lora", "Lora"],
  ["Crimson Pro", "Crimson Pro"],
  ["Libre Baskerville", "Baskerville"],
  ["Spectral", "Spectral"],
  ["Newsreader", "Newsreader"],
  ["Playfair Display", "Playfair"],
  ["Literata", "Literata"],
  ["Courier Prime", "Courier Prime"],
  ["IBM Plex Mono", "Plex Mono"],
  ["Inter", "Inter"],
];
const THEMES = {
  ink: "#0e0e10",
  charcoal: "#1c1c1f",
  warm: "#16120e",
  blue: "#0b0f17",
  light: "#f5f2eb",
};
let S = {
    font: "Cormorant Garamond",
    size: 22,
    lh: 17,
    measure: 38,
    theme: "ink",
    focus: false,
  },
  legacy = null;
try {
  const o = JSON.parse(localStorage.getItem("quill") || "{}");
  legacy =
    o.title || o.text ? { title: o.title || "", text: o.text || "" } : null;
  for (const k in S) if (k !== "focus" && k in o) S[k] = o[k];
} catch (e) {}
let sb = null,
  uid = null,
  me = "",
  roles = new Map(),
  items = new Map(),
  cur = null,
  saveT = null,
  prefT = null,
  loadedAt = 0,
  ready = false,
  srv = new Map(),
  presCh = null,
  presId = null,
  publicMode = false,
  anns = new Map(),
  review = false,
  pend = null,
  focusA = null,
  filterA = null,
  replyTo = null,
  posT = null,
  lastSnap = new Map();
let closed = new Set(),
  renaming = null;

/* ---------- settings ---------- */
function apply() {
  root.style.setProperty("--font", `'${S.font}',Georgia,serif`);
  root.style.setProperty("--size", S.size + "px");
  root.style.setProperty("--lh", S.lh / 10);
  root.style.setProperty("--measure", S.measure + "em");
  S.theme === "ink"
    ? root.removeAttribute("data-theme")
    : root.setAttribute("data-theme", S.theme);
  $("size").value = S.size;
  $("lh").value = S.lh;
  $("measure").value = S.measure;
  $("focusBtn").classList.toggle("on", S.focus);
  document
    .querySelectorAll("#fonts button")
    .forEach((b) => b.classList.toggle("on", b.dataset.f === S.font));
  grow();
}
function savePrefs() {
  try {
    localStorage.setItem("quill", JSON.stringify(S));
  } catch (e) {}
  if (uid) {
    clearTimeout(prefT);
    prefT = setTimeout(
      () =>
        sb
          .from("prefs")
          .upsert({ user_id: uid, data: (({ focus, ...P }) => P)(S) })
          .then(() => {}),
      800,
    );
  }
}
function loadGF(name) {
  const l = document.createElement("link");
  l.rel = "stylesheet";
  l.href =
    "https://fonts.googleapis.com/css2?family=" +
    encodeURIComponent(name).replace(/%20/g, "+") +
    ":ital@0;1&display=swap";
  document.head.appendChild(l);
  return l;
}
FONTS.forEach(([f, l]) => {
  const b = document.createElement("button");
  b.textContent = l;
  b.dataset.f = f;
  b.style.fontFamily = `'${f}',serif`;
  b.onclick = () => {
    S.font = f;
    apply();
    savePrefs();
  };
  $("fonts").appendChild(b);
});
Object.entries(THEMES).forEach(([t, c]) => {
  const b = document.createElement("button");
  b.className = "sw";
  b.style.background = c;
  b.title = t;
  b.onclick = () => {
    S.theme = t;
    apply();
    savePrefs();
  };
  $("themes").appendChild(b);
});
$("loadFont").onclick = () => {
  const n = $("custom").value.trim();
  if (!n) return;
  const l = loadGF(n);
  $("fontMsg").textContent = "Loading…";
  l.onload = () =>
    document.fonts.load(`16px "${n}"`).then((r) => {
      if (r.length) {
        S.font = n;
        apply();
        savePrefs();
        $("fontMsg").textContent = n + " applied";
      } else $("fontMsg").textContent = "Couldn't find that font";
    });
  l.onerror = () => ($("fontMsg").textContent = "Couldn't find that font");
};
["size", "lh", "measure"].forEach(
  (k) =>
    ($(k).oninput = (e) => {
      S[k] = +e.target.value;
      apply();
      savePrefs();
    }),
);
$("setBtn").onclick = (e) => {
  e.stopPropagation();
  $("panel").classList.toggle("open");
};
document.addEventListener("click", (e) => {
  if (!$("panel").contains(e.target)) $("panel").classList.remove("open");
});
const isDesk = () =>
  innerWidth > 800 && matchMedia("(hover:hover) and (pointer:fine)").matches;
function setFocus(on) {
  S.focus = on;
  apply();
  if (isDesk()) {
    if (on && !document.fullscreenElement && root.requestFullscreen)
      root.requestFullscreen().catch(() => {});
    if (!on && document.fullscreenElement)
      document.exitFullscreen().catch(() => {});
  }
}
$("focusBtn").onclick = () => setFocus(!S.focus);
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && S.focus && isDesk()) {
    S.focus = false;
    apply();
  }
});

/* ---------- storage ---------- */
const status = (t) => ($("saved").textContent = t);
const uid_ = () =>
  "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function persistLocal() {
  try {
    localStorage.setItem("inw_lib", JSON.stringify([...items]));
    status("Saved on this device");
  } catch (e) {
    status("Not saved");
  }
}
const dmp = window.diff_match_patch ? new diff_match_patch() : null;
function spans(a, b) {
  const d = dmp.diff_main(a, b);
  dmp.diff_cleanupSemantic(d);
  let p = 0;
  const o = [];
  for (const [op, t] of d) {
    if (op === 0) p += t.length;
    else if (op === -1) {
      o.push([p, p + t.length]);
      p += t.length;
    } else o.push([p, p]);
  }
  return o;
}
function clash([a, b], [c, d]) {
  if (a === b && c === d) return a === c;
  if (a === b) return a > c && a < d;
  if (c === d) return c > a && c < b;
  return a < d && c < b;
}
function merge3(base, mine, theirs) {
  if (mine === base) return theirs;
  if (theirs === base || theirs === mine) return mine;
  if (!dmp) return null;
  const A = spans(base, mine),
    B = spans(base, theirs);
  if (A.some((x) => B.some((y) => clash(x, y)))) return null;
  const [out, ok] = dmp.patch_apply(dmp.patch_make(base, mine), theirs);
  return ok.every(Boolean) ? out : null;
}
function setBody(v) {
  const b = $("body");
  if (b.value === v) return;
  const s = b.selectionStart,
    e = b.selectionEnd,
    d = dmp && document.activeElement === b ? dmp.diff_main(b.value, v) : null;
  b.value = v;
  if (d) {
    b.selectionStart = dmp.diff_xIndex(d, s);
    b.selectionEnd = dmp.diff_xIndex(d, e);
  }
  grow();
  stats();
}
async function snap(id, text, by, why, title) {
  try {
    await sb.from("note_versions").insert({
      note_id: id,
      text,
      title: title || null,
      saved_by: by || null,
      reason: why,
    });
  } catch (e) {}
}
function mergeRemote(id, r) {
  const loc = items.get(id),
    base = srv.get(id) || { title: loc.title, text: loc.text };
  const dirty = loc.text !== base.text || loc.title !== base.title;
  srv.set(id, { title: r.title, text: r.text, updatedAt: r.updatedAt });
  let text = r.text,
    title = r.title;
  if (dirty) {
    const m = merge3(base.text, loc.text, r.text);
    title = loc.title !== base.title ? loc.title : r.title;
    if (m === null) {
      snap(id, r.text, r.editor, "conflict");
      text = loc.text;
      status("Edit conflict · kept yours, theirs is in history");
    } else {
      text = m;
      status(
        "Merged changes from " +
          ((r.editor || "").split("@")[0] || "another editor"),
      );
    }
  }
  const n = {
    ...loc,
    ...r,
    title,
    text,
    updatedAt: dirty ? Date.now() : r.updatedAt,
  };
  items.set(id, n);
  if (id === cur) {
    if ($("title").value !== title) $("title").value = title;
    setBody(text);
    loadedAt = n.updatedAt;
  }
  if (dirty && (text !== r.text || title !== r.title)) {
    clearTimeout(saveT);
    saveT = setTimeout(async () => {
      saveT = null;
      await put(id);
      renderTree();
    }, 300);
  }
}
function leavePresence() {
  if (presCh && sb) sb.removeChannel(presCh);
  presCh = null;
  presId = null;
  $("pres").textContent = "";
}
function joinPresence(id) {
  if (!uid || !sb || presId === id) return;
  leavePresence();
  presId = id;
  const ch = sb.channel("pres-" + id, { config: { presence: { key: uid } } });
  ch.on("presence", { event: "sync" }, () => {
    const o = Object.entries(ch.presenceState())
      .filter(([k]) => k !== uid)
      .map(([, v]) => v[0] && v[0].name)
      .filter(Boolean);
    $("pres").textContent = o.length
      ? o.join(", ") + (o.length > 1 ? " are here" : " is here")
      : "";
  }).subscribe((s) => {
    if (s === "SUBSCRIBED") ch.track({ name: me.split("@")[0] });
  });
  presCh = ch;
}
async function put(id) {
  const it = items.get(id);
  if (!it) return;
  if (uid) {
    try {
      let error;
      const role = roleOf(id, it),
        sv = srv.get(id);
      if (it.type === "doc" && sv) {
        if (role !== "owner" && role !== "edit") return;
        if (!lastSnap.has(id)) {
          lastSnap.set(id, 0);
          snap(id, sv.text, it.editor, "before edits", sv.title);
        }
        const { data, error: e } = await sb
          .from("notes")
          .update({
            title: it.title || null,
            text: it.text || null,
            parent: it.parent || null,
            updated_at: it.updatedAt,
            last_editor: me,
          })
          .eq("id", id)
          .eq("updated_at", sv.updatedAt)
          .select("id");
        error = e;
        if (!e && !(data && data.length)) {
          const { data: row } = await sb
            .from("notes")
            .select("*")
            .eq("id", id)
            .maybeSingle();
          if (row) {
            mergeRemote(id, fromRow(row));
            return;
          }
          error = true;
        } else if (!e) {
          srv.set(id, {
            title: it.title || "",
            text: it.text || "",
            updatedAt: it.updatedAt,
          });
          if (Date.now() - lastSnap.get(id) > 3e5) {
            lastSnap.set(id, Date.now());
            snap(id, it.text, me, "autosave", it.title);
          }
        }
      } else if (isOwn(it)) {
        ({ error } = await sb.from("notes").upsert(toRow(id, it)));
        if (!error && it.type === "doc")
          srv.set(id, {
            title: it.title || "",
            text: it.text || "",
            updatedAt: it.updatedAt || 0,
          });
      } else return;
      status(error ? "Not saved" : "Saved · synced");
    } catch (e) {
      status("Not saved");
    }
  } else persistLocal();
}
async function remove(id) {
  items.delete(id);
  if (uid) {
    try {
      await sb.from("notes").delete().eq("id", id);
    } catch (e) {}
  } else persistLocal();
}
async function flush() {
  if (saveT) {
    clearTimeout(saveT);
    saveT = null;
    await put(cur);
  }
}

/* ---------- documents ---------- */
var fastGrow = false;
function grow() {
  const b = $("body"),
    m = $("main");
  if (fastGrow) {
    fastGrow = false;
    if (b.scrollHeight > b.clientHeight) b.style.height = b.scrollHeight + "px";
    renderHL();
    return;
  }
  const st = m.scrollTop;
  b.style.height = "auto";
  b.style.height = Math.max(b.scrollHeight, innerHeight * 0.6) + "px";
  m.scrollTo({ top: st, behavior: "instant" });
  renderHL();
}
$("body").addEventListener("beforeinput", (e) => {
  fastGrow = /^insert/.test(e.inputType || "");
});
function stats() {
  const w = ($("body").value.trim().match(/\S+/g) || []).length;
  $("wc").textContent = w.toLocaleString() + (w === 1 ? " word" : " words");
  $("rt").textContent = w ? Math.max(1, Math.round(w / 230)) + " min read" : "";
}
function loadDoc(id) {
  const it = items.get(id);
  if (!it) return;
  cur = id;
  loadedAt = it.updatedAt || 0;
  $("title").value = it.title || "";
  $("body").value = it.text || "";
  grow();
  stats();
  applyRO();
  try {
    localStorage.setItem("inw_cur", id);
  } catch (e) {}
  renderTree();
  joinPresence(id);
  loadAnns(id);
}
async function openDoc(id) {
  if (id === cur) return;
  await flush();
  loadDoc(id);
  if (innerWidth <= 800) setSideOpen(false);
  $("main").scrollTop = 0;
}
async function newNote(parent = null) {
  await flush();
  const id = uid_();
  items.set(id, {
    type: "doc",
    title: "",
    text: "",
    parent,
    updatedAt: Date.now(),
  });
  await put(id);
  loadDoc(id);
  if (innerWidth <= 800) setSideOpen(false);
  $("title").focus();
}
async function newFolder() {
  await flush();
  const id = uid_();
  items.set(id, { type: "folder", name: "New folder", updatedAt: Date.now() });
  await put(id);
  renaming = id;
  renderTree();
}
function onType() {
  const it = items.get(cur);
  if (!it) return;
  const n = {
    ...it,
    title: $("title").value,
    text: $("body").value,
    updatedAt: Date.now(),
  };
  items.set(cur, n);
  loadedAt = n.updatedAt;
  grow();
  stats();
  status("Saving…");
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    saveT = null;
    await put(cur);
    renderTree();
  }, 700);
  $("hd").classList.add("hide");
  $("ft").classList.add("hide");
  if (S.focus) {
    const b = $("body"),
      m = $("main"),
      p = b.selectionStart;
    requestAnimationFrame(() => {
      m.scrollTop = Math.max(
        0,
        b.offsetTop +
          (p / Math.max(b.value.length, 1)) * b.scrollHeight -
          m.clientHeight * 0.45,
      );
    });
  }
}
$("body").addEventListener("input", onType);
$("title").addEventListener("input", onType);
$("title").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("body").focus();
  }
});
["mousemove", "touchstart"].forEach((ev) =>
  document.addEventListener(
    ev,
    () => {
      $("hd").classList.remove("hide");
      $("ft").classList.remove("hide");
    },
    { passive: true },
  ),
);
$("copyBtn").onclick = async () => {
  const t =
    ($("title").value ? $("title").value + "\n\n" : "") + $("body").value;
  try {
    await navigator.clipboard.writeText(t);
  } catch (e) {
    $("body").select();
    document.execCommand("copy");
  }
  $("copyBtn").textContent = "Copied";
  setTimeout(() => ($("copyBtn").textContent = "Copy"), 1400);
};
let downloadId = null;
function openDownload(id) {
  downloadId = id;
  $("downloadModal").style.display = "flex";
}
function download(id, format) {
  const it = items.get(id);
  if (!it) return;
  const ext = format === "md" ? ".md" : ".txt";
  const name =
    ((it.title || "Untitled").replace(/[^\w\- ]+/g, "").trim() || "Untitled") +
    ext;
  const content = (it.title ? it.title + "\n\n" : "") + (it.text || "");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([content], {
      type:
        format === "md"
          ? "text/markdown;charset=utf-8"
          : "text/plain;charset=utf-8",
    }),
  );
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  $("downloadModal").style.display = "none";
  downloadId = null;
}
addEventListener("resize", grow);

/* ---------- library tree ---------- */
function docRow(id, it) {
  const wrap = el("div"),
    r = el("div", "row" + (id === cur ? " cur" : ""));
  r.append(el("span", "t", it.title || "Untitled"));
  const m = el("button", "bare m", "⋯");
  m.title = "More";
  m.onclick = (e) => {
    e.stopPropagation();
    openItemMenu(m, id, it);
  };
  r.append(m);
  r.onclick = () => openDoc(id);
  wrap.append(r);
  return wrap;
}
function openItemMenu(anchor, id, it) {
  const own = isOwn(it);
  openMenu(anchor, (pop) => {
    if (own) {
      const sel = document.createElement("select");
      sel.className = "pm-select";
      sel.append(new Option("Move to…", "", true, true));
      sel.append(new Option("No folder", "__root"));
      for (const [fid, f] of items)
        if (f.type === "folder") sel.append(new Option(f.name, fid));
      sel.onchange = async () => {
        if (!sel.value) return;
        const n = {
          ...it,
          parent: sel.value === "__root" ? null : sel.value,
          updatedAt: Date.now(),
        };
        items.set(id, n);
        await put(id);
        closeMenus();
        renderTree();
      };
      pop.append(sel);
      if (uid) {
        const sh = el("button", "pm-item", "Share");
        sh.onclick = () => {
          closeMenus();
          openShare(id);
        };
        pop.append(sh);
      }
    }
    const dl = el("button", "pm-item", "Download");
    dl.onclick = () => {
      closeMenus();
      openDownload(id);
    };
    pop.append(dl);
    const dn = el("button", "pm-item danger", own ? "Delete" : "Remove");
    let armed = false;
    dn.onclick = async (e) => {
      e.stopPropagation();
      if (!armed) {
        armed = true;
        dn.textContent = "Confirm";
        return;
      }
      if (own) await remove(id);
      else {
        try {
          await sb.from("shares").delete().eq("note_id", id).eq("email", me);
        } catch (e) {}
        items.delete(id);
        roles.delete(id);
      }
      closeMenus();
      if (cur === id) {
        const next = [...items]
          .filter(([, v]) => v.type === "doc")
          .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
        next ? loadDoc(next[0]) : newNote();
      } else renderTree();
    };
    pop.append(dn);
  });
}
function openFolderMenu(anchor, fid, f, kids) {
  openMenu(anchor, (pop) => {
    const rn = el("button", "pm-item", "Rename");
    rn.onclick = () => {
      closeMenus();
      renaming = fid;
      renderTree();
    };
    pop.append(rn);
    const dn = el("button", "pm-item danger", "Delete");
    let armed = false;
    dn.onclick = async (e) => {
      e.stopPropagation();
      if (!armed) {
        armed = true;
        dn.textContent = "Confirm delete";
        return;
      }
      for (const [id, d] of kids) {
        items.set(id, { ...d, parent: null, updatedAt: Date.now() });
        await put(id);
      }
      await remove(fid);
      closeMenus();
      renderTree();
    };
    pop.append(dn);
  });
}
function renderTree() {
  const t = $("tree");
  t.textContent = "";
  const docs = [...items].filter(([, v]) => v.type === "doc" && isOwn(v)),
    shared = [...items].filter(([, v]) => v.type === "doc" && !isOwn(v)),
    folders = [...items]
      .filter(([, v]) => v.type === "folder")
      .sort((a, b) => a[1].name.localeCompare(b[1].name));
  const byDate = (a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0);
  docs
    .filter(([, d]) => !d.parent || !items.has(d.parent))
    .sort(byDate)
    .forEach(([id, d]) => t.append(docRow(id, d)));
  for (const [fid, f] of folders) {
    const kids = docs.filter(([, d]) => d.parent === fid).sort(byDate),
      wrap = el("div"),
      r = el("div", "row");
    const isClosed = closed.has(fid);
    r.append(el("span", null, isClosed ? "▸" : "▾"));
    if (renaming === fid) {
      const inp = el("input", "ren");
      inp.value = f.name;
      const done = async () => {
        const v = inp.value.trim() || f.name;
        renaming = null;
        items.set(fid, { ...f, name: v, updatedAt: Date.now() });
        await put(fid);
        renderTree();
      };
      inp.onkeydown = (e) => {
        if (e.key === "Enter") done();
      };
      inp.onblur = done;
      inp.onclick = (e) => e.stopPropagation();
      r.append(inp);
      setTimeout(() => {
        inp.focus();
        inp.select();
      });
    } else
      r.append(
        el("span", "t", f.name + (kids.length ? "  " + kids.length : "")),
      );
    const add = el("button", "bare m", "+");
    add.title = "New note here";
    add.onclick = (e) => {
      e.stopPropagation();
      closed.delete(fid);
      newNote(fid);
    };
    const m = el("button", "bare m", "⋯");
    m.title = "More";
    m.onclick = (e) => {
      e.stopPropagation();
      openFolderMenu(m, fid, f, kids);
    };
    r.append(add, m);
    r.onclick = () => {
      isClosed ? closed.delete(fid) : closed.add(fid);
      renderTree();
    };
    wrap.append(r);
    if (!isClosed && kids.length) {
      const k = el("div", "kids");
      kids.forEach(([id, d]) => k.append(docRow(id, d)));
      wrap.append(k);
    }
    t.append(wrap);
  }
  if (shared.length) {
    t.append(el("div", "sec", "Shared with me"));
    shared.sort(byDate).forEach(([id, d]) => t.append(docRow(id, d)));
  }
  if (!items.size) t.append(el("div", "row", "No notes yet"));
}
$("newNote").onclick = () => newNote();
$("newFolder").onclick = newFolder;
$("menuBtn").onclick = () => setSideOpen(!$("side").classList.contains("open"));

/* ---------- boot ---------- */
function firstOpen() {
  if (![...items.values()].some((v) => v.type === "doc")) {
    const id = uid_();
    items.set(id, {
      type: "doc",
      title: legacy ? legacy.title : "",
      text: legacy ? legacy.text : "",
      parent: null,
      updatedAt: Date.now(),
    });
    put(id);
    cur = id;
  }
  if (!cur || !items.has(cur)) {
    let c = null;
    try {
      c = localStorage.getItem("inw_cur");
    } catch (e) {}
    cur = items.has(c)
      ? c
      : [...items]
          .filter(([, v]) => v.type === "doc")
          .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0][0];
  }
  loadDoc(cur);
}
const CFG = {
  url: "https://ycdheygbqkscnvdwjtsv.supabase.co",
  key: "sb_publishable_4Ld77tbggit45cMJ_OTXhg_kTy7ShVP",
};
const toRow = (id, i) => ({
  id,
  user_id: uid,
  type: i.type,
  title: i.title || null,
  name: i.name || null,
  text: i.text || null,
  parent: i.parent || null,
  link_role: i.linkRole || null,
  updated_at: i.updatedAt || Date.now(),
  last_editor: me,
});
const fromRow = (r) => ({
  type: r.type,
  title: r.title || "",
  name: r.name || "",
  text: r.text || "",
  parent: r.parent || null,
  owner: r.user_id,
  linkRole: r.link_role || null,
  updatedAt: Number(r.updated_at),
  editor: r.last_editor || "",
});
const isOwn = (it) => !it.owner || it.owner === uid;
const roleOf = (id, it) => (isOwn(it) ? "owner" : roles.get(id) || "view");
function applyRO() {
  const it = items.get(cur);
  if (!it) return;
  const ro = review || (!isOwn(it) && roleOf(cur, it) !== "edit");
  $("title").readOnly = ro;
  $("body").readOnly = ro;
  if (ro && !review)
    status(roleOf(cur, it) === "comment" ? "Comment only" : "View only");
}
function afterRemote() {
  const it = items.get(cur);
  if (!it) {
    const n = [...items].filter(([, v]) => v.type === "doc")[0];
    if (n) loadDoc(n[0]);
    else firstOpen();
    return;
  }
  if (
    !saveT &&
    (it.updatedAt || 0) !== loadedAt &&
    document.activeElement !== $("body") &&
    document.activeElement !== $("richBody") &&
    document.activeElement !== $("title")
  )
    loadDoc(cur);
  else {
    renderTree();
    applyRO();
  }
}
function onChange(p) {
  if (p.eventType === "DELETE") {
    items.delete(p.old.id);
  } else {
    const r = fromRow(p.new),
      loc = items.get(p.new.id),
      sv = srv.get(p.new.id);
    if (loc && r.type === "doc" && sv && r.updatedAt > sv.updatedAt) {
      mergeRemote(p.new.id, r);
      afterRemote();
      return;
    }
    if (loc && r.updatedAt <= (loc.updatedAt || 0)) {
      if (r.linkRole !== loc.linkRole)
        items.set(p.new.id, { ...loc, linkRole: r.linkRole });
      return;
    }
    items.set(p.new.id, r);
    if (r.type === "doc")
      srv.set(p.new.id, {
        title: r.title,
        text: r.text,
        updatedAt: r.updatedAt,
      });
    if (!isOwn(r) && !roles.has(p.new.id)) refetchAll();
  }
  afterRemote();
}
async function refetchAll() {
  const [n, s] = await Promise.all([
    sb.from("notes").select("*"),
    sb.from("shares").select("note_id,role,email"),
  ]);
  if (s.data)
    roles = new Map(
      s.data.filter((x) => x.email === me).map((x) => [x.note_id, x.role]),
    );
  if (!n.data) return;
  const ids = new Set(n.data.map((r) => r.id));
  for (const r of n.data) {
    const x = fromRow(r),
      loc = items.get(r.id),
      sv = srv.get(r.id);
    if (x.type === "doc" && loc && sv && x.updatedAt > sv.updatedAt) {
      mergeRemote(r.id, x);
      continue;
    }
    if (x.type === "doc" && !sv)
      srv.set(r.id, { title: x.title, text: x.text, updatedAt: x.updatedAt });
    if (!loc || x.updatedAt > (loc.updatedAt || 0)) items.set(r.id, x);
    else items.set(r.id, { ...loc, linkRole: x.linkRole });
  }
  for (const [id, it] of [...items])
    if (!ids.has(id) && (id !== cur || !isOwn(it))) items.delete(id);
  afterRemote();
}
async function handleLink() {
  let p = "";
  try {
    p = localStorage.getItem("inw_pending") || "";
  } catch (e) {}
  const tok = location.hash.startsWith("#n=") ? location.hash : p;
  if (!tok.startsWith("#n=")) return;
  const id = tok.slice(3);
  try {
    localStorage.removeItem("inw_pending");
  } catch (e) {}
  history.replaceState(null, "", location.pathname);
  if (!items.has(id)) {
    try {
      await sb.rpc("claim_linked_note", { nid: id });
    } catch (e) {}
    await refetchAll();
  }
  if (items.has(id)) await openDoc(id);
}
async function openPublicNote(token) {
  publicMode = true;
  $("login").style.display = "none";
  $("side").classList.remove("open");
  $("side").style.display = "none";
  $("menuBtn").style.display = "none";
  $("shareBtn").style.display = "none";
  $("revBtn").style.display = "none";
  $("hisBtn").style.display = "none";
  $("focusBtn").style.display = "none";
  $("copyBtn").style.display = "none";
  $("setBtn").style.display = "none";
  $("fmt").style.display = "none";
  document.documentElement.classList.add("public-share-view");
  const { data, error } = await sb.rpc("get_public_note", { p_token: token });
  const note = Array.isArray(data) ? data[0] : data;
  if (error || !note) {
    const id = "public-link-error";
    items = new Map([[id, { type: "doc", title: "Shared note unavailable", text: "This public link may have been revoked or is invalid.", owner: "public", updatedAt: Date.now() }]]);
    cur = id;
    loadDoc(id);
    applyRO();
    status("Link unavailable");
    return;
  }
  const id = "public-link";
  items = new Map([[id, { type: "doc", title: note.title || "", text: note.text || "", owner: "public", updatedAt: Date.now() }]]);
  cur = id;
  loadDoc(id);
  applyRO();
  status("Public view");
}
function loadLocal() {
  try {
    items = new Map(JSON.parse(localStorage.getItem("inw_lib") || "[]"));
  } catch (e) {
    items = new Map();
  }
  ready = true;
  firstOpen();
}
async function startCloud(session) {
  uid = session.user.id;
  me = (session.user.email || "").toLowerCase();
  $("login").style.display = "none";
  $("who").textContent = me;
  $("acct").style.display = "block";
  $("shareBtn").style.display = "";
  $("revBtn").style.display = "";
  $("hisBtn").style.display = "";
  const [n, sh] = await Promise.all([
    sb.from("notes").select("*"),
    sb.from("shares").select("note_id,role,email"),
  ]);
  if (n.error) {
    uid = null;
    status("Couldn't reach cloud");
    loadLocal();
    return;
  }
  items = new Map((n.data || []).map((r) => [r.id, fromRow(r)]));
  srv = new Map(
    [...items]
      .filter(([, v]) => v.type === "doc")
      .map(([id, v]) => [
        id,
        { title: v.title, text: v.text, updatedAt: v.updatedAt },
      ]),
  );
  roles = new Map(
    ((sh && sh.data) || [])
      .filter((x) => x.email === me)
      .map((x) => [x.note_id, x.role]),
  );
  if (!items.size) {
    try {
      const old = JSON.parse(localStorage.getItem("inw_lib") || "[]");
      if (old.length) {
        items = new Map(old);
        await sb.from("notes").upsert(old.map(([id, i]) => toRow(id, i)));
      }
    } catch (e) {}
  }
  try {
    const pr = await sb.from("prefs").select("data").maybeSingle();
    if (pr.data && pr.data.data) {
      for (const k in S)
        if (k !== "focus" && k in pr.data.data) S[k] = pr.data.data[k];
      if (!FONTS.some((f) => f[0] === S.font)) loadGF(S.font);
      apply();
      try {
        localStorage.setItem("quill", JSON.stringify(S));
      } catch (e) {}
    }
  } catch (e) {}
  ready = true;
  firstOpen();
  sb.channel("inw-" + uid)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "notes" },
      onChange,
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "shares" },
      () => refetchAll(),
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "annotations" },
      onAnn,
    )
    .subscribe();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !saveT) refetchAll();
  });
  handleLink();
}

/* ---------- annotations ---------- */
const PAL = ["#e0a85c", "#6fb7d6", "#c88bd6", "#7fc79a", "#e07f7f", "#b5c465"];
const ownerId = () => {
  const it = items.get(cur);
  return it && (it.owner || uid);
};
function colorOf(a) {
  if (a === ownerId()) return PAL[0];
  let h = 0;
  for (const c of String(a)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PAL[1 + (h % 5)];
}
function canAnn() {
  const it = items.get(cur);
  if (!it || !uid) return false;
  const r = roleOf(cur, it);
  return r === "owner" || r === "edit" || r === "comment";
}
function canWrite() {
  const it = items.get(cur);
  if (!it || !uid) return false;
  const r = roleOf(cur, it);
  return r === "owner" || r === "edit";
}
function locate(a, t) {
  const q = a.quote,
    c = a.ctx || "";
  if (t.substr(a.ps, q.length) === q) return [a.ps, a.ps + q.length];
  let best = null,
    sc = 1e12,
    i = -1;
  while ((i = t.indexOf(q, i + 1)) >= 0) {
    const s =
      (t.slice(Math.max(0, i - c.length), i) === c ? 0 : 1e9) +
      Math.abs(i - a.ps);
    if (s < sc) {
      sc = s;
      best = i;
    }
  }
  return best == null ? null : [best, best + q.length];
}
const tops = () => [...anns.values()].filter((a) => !a.parent);
const placed = () => {
  const t = $("body").value;
  return tops().map((a) => ({ a, r: locate(a, t) }));
};
const inThread = (a) =>
  !filterA ||
  a.author_id === filterA ||
  [...anns.values()].some((b) => b.parent === a.id && b.author_id === filterA);
function syncPos() {
  const it = items.get(cur);
  if (!it || !uid) return;
  const t = $("body").value,
    own = isOwn(it);
  for (const a of tops()) {
    const r = locate(a, t);
    if (!r || r[0] === a.ps) continue;
    if (a.author_id !== uid && !own) continue;
    a.ps = r[0];
    a.pe = r[1];
    sb.from("annotations")
      .update({ ps: r[0], pe: r[1] })
      .eq("id", a.id)
      .then(() => {});
  }
}
function paintRich() {
  if (!window.CSS || !CSS.highlights || !window.__richRanges) return;
  [...PAL.keys()].forEach((i) => CSS.highlights.delete("ann-" + i));
  CSS.highlights.delete("ann-on");
  if (!anns.size || S.focus || !uid) return;
  const rs = placed().filter((x) => x.r && !x.a.resolved && inThread(x.a));
  const ranges = window.__richRanges(rs.map((x) => x.r));
  const groups = {};
  rs.forEach((x, i) => {
    if (!ranges[i]) return;
    const k = x.a.id === focusA ? "ann-on" : "ann-" + Math.max(0, PAL.indexOf(colorOf(x.a.author_id)));
    (groups[k] = groups[k] || []).push(ranges[i]);
  });
  for (const k in groups) CSS.highlights.set(k, new Highlight(...groups[k]));
}
function renderHL() {
  paintRich();
  const h = $("hl"),
    b = $("body");
  if (!anns.size || S.focus || !uid) {
    h.textContent = "";
    return;
  }
  const cs = getComputedStyle(b);
  for (const p of [
    "fontFamily",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "letterSpacing",
    "wordSpacing",
    "tabSize",
  ])
    h.style[p] = cs[p];
  h.style.left = b.offsetLeft + "px";
  h.style.top = b.offsetTop + "px";
  h.style.width = b.offsetWidth + "px";
  h.style.height = b.offsetHeight + "px";
  const t = b.value,
    rs = placed()
      .filter((x) => x.r && !x.a.resolved && inThread(x.a))
      .sort((x, y) => x.r[0] - y.r[0]);
  h.textContent = "";
  let p = 0;
  for (const { a, r } of rs) {
    const s = Math.max(r[0], p);
    if (r[1] <= s) continue;
    if (s > p) h.append(t.slice(p, s));
    const m = document.createElement("mark"),
      c = colorOf(a.author_id);
    m.textContent = t.slice(s, r[1]);
    m.dataset.id = a.id;
    m.style.background =
      a.id === focusA ? c + "70" : review ? c + "40" : "none";
    m.style.borderBottom = "1.5px solid " + c + (review ? "" : "aa");
    h.append(m);
    p = r[1];
  }
  h.append(t.slice(p) + "\n");
  clearTimeout(posT);
  posT = setTimeout(syncPos, 2500);
}
function showCompose() {
  const p = replyTo && anns.get(replyTo),
    ok = review && canAnn() && (p || pend);
  $("annNew").style.display = ok ? "block" : "none";
  if (ok) {
    $("annQ").textContent = p
      ? "Replying to " + (p.author_id === uid ? "yourself" : p.author)
      : "“" + $("body").value.slice(pend.s, pend.e).slice(0, 120) + "”";
    $("annX").style.display = p ? "inline" : "none";
  }
}
function renderAnns() {
  renderHL();
  const open = review && uid;
  $("ann").classList.toggle("open", !!open);
  if (!open) return;
  const people = new Map();
  for (const a of anns.values()) people.set(a.author_id, a.author);
  if (filterA && !people.has(filterA)) filterA = null;
  const F = $("annF");
  F.textContent = "";
  F.style.display = people.size > 1 ? "flex" : "none";
  if (people.size > 1) {
    const mk = (id, lb, c) => {
      const b = el("button", null, lb);
      b.style.color = c;
      b.style.opacity = filterA === id ? 1 : 0.45;
      b.onclick = () => {
        filterA = id;
        renderAnns();
      };
      F.append(b);
    };
    mk(null, "All", "var(--text)");
    for (const [id, n] of people) mk(id, id === uid ? "You" : n, colorOf(id));
  }
  const L = $("annList");
  L.textContent = "";
  const it = items.get(cur),
    own = !!(it && isOwn(it)),
    all = [...anns.values()];
  const rows = placed()
    .filter((x) => inThread(x.a))
    .sort((x, y) => (x.r ? x.r[0] : 1e9) - (y.r ? y.r[0] : 1e9));
  if (!rows.length) {
    const e = el(
      "div",
      "ai",
      "No comments yet." + (canAnn() ? " Select a passage to add one." : ""),
    );
    e.style.cursor = "default";
    e.style.color = "var(--muted)";
    L.append(e);
  }
  for (const { a, r } of rows) {
    const c = colorOf(a.author_id),
      d = el(
        "div",
        "ai" + (a.id === focusA ? " on" : "") + (a.resolved ? " rs" : ""),
      );
    d.style.borderLeftColor = c;
    const who = el(
      "b",
      null,
      (a.author_id === uid ? "You" : a.author) +
        (a.author_id === ownerId() && a.author_id !== uid ? " · author" : ""),
    );
    who.style.color = c;
    d.append(
      who,
      el(
        "div",
        "q",
        "“" +
          a.quote.slice(0, 90) +
          (a.quote.length > 90 ? "…" : "") +
          "”" +
          (r ? "" : " · passage removed"),
      ),
      el("div", null, a.body),
    );
    for (const k of all
      .filter((b) => b.parent === a.id)
      .sort((x, y) => x.created_at - y.created_at)) {
      const kd = el("div", "rp"),
        kw = el("b", null, k.author_id === uid ? "You" : k.author);
      kw.style.color = colorOf(k.author_id);
      kd.append(kw, el("div", null, k.body));
      if (k.author_id === uid || own) {
        const x = el("button", null, "Delete"),
          a2 = el("div", "act");
        x.onclick = (e) => {
          e.stopPropagation();
          delAnn(k);
        };
        a2.append(x);
        kd.append(a2);
      }
      d.append(kd);
    }
    const ac = el("div", "act");
    if (canAnn()) {
      const b = el("button", null, "Reply");
      b.onclick = (e) => {
        e.stopPropagation();
        replyTo = a.id;
        pend = null;
        focusA = a.id;
        showCompose();
        $("annT").focus();
      };
      ac.append(b);
    }
    if (a.author_id === uid || own) {
      const rb = el("button", null, a.resolved ? "Reopen" : "Resolve"),
        xb = el("button", null, "Delete");
      rb.onclick = (e) => {
        e.stopPropagation();
        setRes(a);
      };
      xb.onclick = (e) => {
        e.stopPropagation();
        delAnn(a);
      };
      ac.append(rb, xb);
    }
    if (ac.childNodes.length) d.append(ac);
    d.onclick = () => {
      focusA = a.id;
      renderAnns();
      const m = [...$("hl").children].find(
        (x) => x.dataset && x.dataset.id === a.id,
      );
      if (m) m.scrollIntoView({ block: "center", behavior: "smooth" });
    };
    L.append(d);
  }
  const on = L.querySelector(".on");
  if (on) on.scrollIntoView({ block: "nearest" });
}
async function loadAnns(id) {
  anns = new Map();
  renderAnns();
  if (!uid) return;
  const { data } = await sb.from("annotations").select("*").eq("note_id", id);
  if (cur !== id) return;
  anns = new Map((data || []).map((a) => [a.id, a]));
  renderAnns();
}
function onAnn(p) {
  if (p.eventType === "DELETE") anns.delete(p.old.id);
  else if (p.new.note_id === cur) anns.set(p.new.id, p.new);
  else return;
  for (const b of [...anns.values()])
    if (b.parent && !anns.has(b.parent)) anns.delete(b.id);
  renderAnns();
}
async function setRes(a) {
  a.resolved = !a.resolved;
  a.updated_at = Date.now();
  renderAnns();
  const { error } = await sb
    .from("annotations")
    .update({ resolved: a.resolved, updated_at: a.updated_at })
    .eq("id", a.id);
  if (error) {
    a.resolved = !a.resolved;
    renderAnns();
    status("Couldn't update");
  }
}
async function delAnn(a) {
  const gone = [a, ...[...anns.values()].filter((b) => b.parent === a.id)];
  gone.forEach((g) => anns.delete(g.id));
  renderAnns();
  const { error } = await sb.from("annotations").delete().eq("id", a.id);
  if (error) {
    gone.forEach((g) => anns.set(g.id, g));
    renderAnns();
    status("Couldn't delete");
  }
}
$("annAdd").onclick = async () => {
  const body = $("annT").value.trim();
  if (!body || !canAnn()) return;
  const now = Date.now(),
    t = $("body").value,
    base = {
      id: uid_(),
      note_id: cur,
      author_id: uid,
      author: me.split("@")[0],
      body,
      resolved: false,
      created_at: now,
      updated_at: now,
    };
  let a;
  if (replyTo) {
    const p = anns.get(replyTo);
    if (!p) return;
    a = {
      ...base,
      ps: p.ps,
      pe: p.pe,
      quote: p.quote,
      ctx: p.ctx,
      parent: p.id,
    };
  } else {
    if (!pend) return;
    const { s, e } = pend;
    a = {
      ...base,
      ps: s,
      pe: e,
      quote: t.slice(s, e).slice(0, 500),
      ctx: t.slice(Math.max(0, s - 24), s),
      parent: null,
    };
  }
  anns.set(a.id, a);
  $("annT").value = "";
  replyTo = null;
  pend = null;
  focusA = a.parent || a.id;
  renderAnns();
  showCompose();
  const { error } = await sb.from("annotations").insert(a);
  if (error) {
    anns.delete(a.id);
    renderAnns();
    status("Couldn't add comment");
  }
};
$("annX").onclick = () => {
  replyTo = null;
  showCompose();
};
let selT = null;
document.addEventListener("selectionchange", () => {
  if (!review) return;
  clearTimeout(selT);
  selT = setTimeout(onReviewSelection, 120);
});
function onReviewSelection() {
  const rich = $("richBody"), sel = getSelection();
  const useRich = document.documentElement.classList.contains("rich-mode") && window.__richSel;
  const inRich = useRich && sel && sel.rangeCount && rich.contains(sel.anchorNode);
  const inBody = !useRich && document.activeElement === $("body");
  if (!inRich && !inBody) return; // e.g. focus moved into the comment box: keep pend as is
  const b = $("body");
  const rv = inRich ? window.__richSel() : { s: b.selectionStart, e: b.selectionEnd };
  if (!rv) { pend = null; showCompose(); return; }
  const { s, e } = rv;
  if (e > s) {
    replyTo = null;
    pend = { s, e };
    showCompose();
  } else {
    pend = null;
    showCompose();
    const hit = placed().find((x) => x.r && !x.a.resolved && s >= x.r[0] && s < x.r[1]);
    if (hit && focusA !== hit.a.id) {
      focusA = hit.a.id;
      renderAnns();
    }
  }
}
$("revBtn").onclick = () => {
  review = !review;
  pend = null;
  replyTo = null;
  focusA = null;
  $("revBtn").textContent = review ? "Write" : "Review";
  applyRO();
  renderAnns();
  showCompose();
};

/* ---------- history ---------- */
async function openHist() {
  await flush();
  if (!uid || !cur) return;
  const L = $("hList");
  L.textContent = "Loading…";
  $("hist").style.display = "flex";
  const { data, error } = await sb
    .from("note_versions")
    .select("id,text,title,saved_by,reason,created_at")
    .eq("note_id", cur)
    .order("created_at", { ascending: false })
    .limit(60);
  L.textContent = "";
  if (error || !data || !data.length) {
    L.textContent = error
      ? "Couldn't load history."
      : "No versions yet. They're saved as you write.";
    return;
  }
  for (const v of data) {
    const d = el("div", "hv"),
      w = v.saved_by
        ? v.saved_by === me
          ? "You"
          : v.saved_by.split("@")[0]
        : "Earlier edit",
      n = (v.text || "").trim().split(/\s+/).filter(Boolean).length;
    const t = el(
      "div",
      "t",
      new Date(v.created_at).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) +
        " · " +
        w +
        " · " +
        n +
        " words" +
        (v.reason === "conflict"
          ? " · conflict copy"
          : v.reason === "before edits"
            ? " · before edits"
            : ""),
    );
    const bx = el("div", "hb"),
      pr = el("pre", null, (v.title ? v.title + "\n\n" : "") + (v.text || ""));
    bx.append(pr);
    if (canWrite()) {
      const rb = el("button", null, "Restore this version");
      let armed = false;
      rb.onclick = () => {
        if (!armed) {
          armed = true;
          rb.textContent = "Tap again to restore";
          return;
        }
        restoreV(v);
      };
      bx.append(rb);
    }
    t.onclick = () => {
      bx.style.display = bx.style.display === "block" ? "none" : "block";
    };
    d.append(t, bx);
    L.append(d);
  }
}
async function restoreV(v) {
  const it = items.get(cur);
  if (!it) return;
  await snap(cur, it.text, me, "before restore", it.title);
  const n = {
    ...it,
    title: v.title || it.title || "",
    text: v.text || "",
    updatedAt: Date.now(),
  };
  items.set(cur, n);
  $("title").value = n.title;
  setBody(n.text);
  loadedAt = n.updatedAt;
  stats();
  $("hist").style.display = "none";
  status("Restoring…");
  await put(cur);
  renderTree();
}
$("downloadClose").onclick = () => {
  $("downloadModal").style.display = "none";
  downloadId = null;
};
$("downloadModal").onclick = (e) => {
  if (e.target === $("downloadModal")) {
    $("downloadModal").style.display = "none";
    downloadId = null;
  }
};
$("downloadTxt").onclick = () => download(downloadId, "txt");
$("downloadMd").onclick = () => download(downloadId, "md");
$("hisBtn").onclick = openHist;
$("hClose").onclick = () => {
  $("hist").style.display = "none";
};
$("hist").onclick = (e) => {
  if (e.target === $("hist")) $("hist").style.display = "none";
};

/* ---------- sharing ---------- */
let shareId = null;
let activePublicToken = "";
async function openShare(id) {
  await flush();
  const it = items.get(id);
  if (!it || !uid) return;
  shareId = id;
  const own = isOwn(it);
  $("shTitle").textContent = it.title || "Untitled";
  $("shMsg").textContent = "";
  $("shOwn").style.display = own ? "block" : "none";
  $("shNote").style.display = own ? "none" : "block";
  $("shNote").textContent =
    roleOf(id, it) === "edit"
      ? "This note was shared with you. You can edit it."
      : roleOf(id, it) === "comment"
        ? "This note was shared with you. You can comment on it."
        : "This note was shared with you. You can view it.";
  if (own) {
    $("linkRole").value = it.linkRole || "";
    $("shLink").value = location.origin + "/#n=" + id;
    await renderPublicShare();
    renderShares();
  }
  $("share").style.display = "flex";
}
async function renderPublicShare() {
  activePublicToken = "";
  $("shPublicLink").value = "";
  $("shPublicCopy").disabled = true;
  $("shPublicAction").textContent = "Create link";
  const { data, error } = await sb.rpc("get_public_note_share_token", { p_note_id: shareId });
  const token = typeof data === "string" ? data : Array.isArray(data) ? data[0] : data?.get_public_note_share_token;
  if (!error && token) {
    activePublicToken = token;
    $("shPublicLink").value = location.origin + location.pathname + "#p=" + token;
    $("shPublicCopy").disabled = false;
    $("shPublicAction").textContent = "Revoke link";
  }
}
async function renderShares() {
  const { data } = await sb
    .from("shares")
    .select("*")
    .eq("note_id", shareId)
    .eq("owner_id", uid);
  const box = $("people");
  box.textContent = "";
  (data || [])
    .sort((a, b) => a.email.localeCompare(b.email))
    .forEach((sr) => {
      const row = el("div", "person"),
        sel = Dropdown(
          [
            { value: "edit", label: "Can edit" },
            { value: "comment", label: "Can comment" },
            { value: "view", label: "Can view" },
          ],
          sr.role,
        );
      sel.onchange = async () => {
        await sb
          .from("shares")
          .update({ role: sel.value })
          .eq("note_id", shareId)
          .eq("email", sr.email);
      };
      const x = el("button", "bare", "✕");
      x.onclick = async () => {
        await sb
          .from("shares")
          .delete()
          .eq("note_id", shareId)
          .eq("email", sr.email);
        renderShares();
      };
      row.append(el("span", null, sr.email), sel, x);
      box.append(row);
    });
}
$("shareBtn").onclick = () => openShare(cur);
$("shClose").onclick = () => {
  $("share").style.display = "none";
};
$("share").onclick = (e) => {
  if (e.target === $("share")) $("share").style.display = "none";
};
$("shAdd").onclick = async () => {
  const em = $("shEmail").value.trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(em)) {
    $("shMsg").textContent = "Enter a valid email address.";
    return;
  }
  if (em === me) {
    $("shMsg").textContent = "That's your own email.";
    return;
  }
  const { error } = await sb
    .from("shares")
    .upsert(
      { note_id: shareId, owner_id: uid, email: em, role: $("shRole").value },
      { onConflict: "note_id,email" },
    );
  $("shMsg").textContent = error
    ? "Couldn't share. Try again."
    : "Shared. Send them the link below.";
  if (!error) {
    $("shEmail").value = "";
    renderShares();
  }
};
$("linkRole").onchange = async () => {
  const v = $("linkRole").value || null,
    it = items.get(shareId);
  if (!it) return;
  items.set(shareId, { ...it, linkRole: v });
  const { error } = await sb
    .from("notes")
    .update({ link_role: v })
    .eq("id", shareId);
  $("shMsg").textContent = error
    ? "Couldn't change link access."
    : v
      ? "Anyone signed in with the link can open it."
      : "Link access is off.";
};
$("shPublicAction").onclick = async () => {
  if (!shareId || !uid) return;
  const action = $("shPublicAction");
  action.disabled = true;
  const result = activePublicToken
    ? await sb.rpc("revoke_public_note_share", { p_note_id: shareId })
    : await sb.rpc("create_public_note_share", { p_note_id: shareId });
  action.disabled = false;
  if (result.error) {
    $("shMsg").textContent = "Couldn't update public link. Apply the public sharing database migration, then try again.";
    return;
  }
  if (activePublicToken) {
    activePublicToken = "";
    $("shPublicLink").value = "";
    $("shPublicCopy").disabled = true;
    action.textContent = "Create link";
    $("shMsg").textContent = "Public link revoked.";
  } else {
    const token = typeof result.data === "string" ? result.data : Array.isArray(result.data) ? result.data[0] : result.data?.create_public_note_share;
    if (!token) {
      $("shMsg").textContent = "The server didn't return a public link token.";
      return;
    }
    activePublicToken = token;
    $("shPublicLink").value = location.origin + location.pathname + "#p=" + token;
    $("shPublicCopy").disabled = false;
    action.textContent = "Revoke link";
    $("shMsg").textContent = "Public link created. Anyone with it can view this note.";
  }
};
$("shPublicCopy").onclick = async () => {
  const link = $("shPublicLink").value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
  } catch (e) {
    $("shPublicLink").select();
    document.execCommand("copy");
  }
  $("shMsg").textContent = "Public link copied.";
};
$("shCopy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("shLink").value);
  } catch (e) {
    $("shLink").select();
    document.execCommand("copy");
  }
  $("shMsg").textContent = "Link copied.";
};
$("sendLink").onclick = async () => {
  const email = $("email").value.trim();
  if (!email) return;
  $("loginMsg").textContent = "Sending…";
  const { error } = await sb.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: location.origin + location.pathname },
  });
  $("loginMsg").textContent = error
    ? error.message
    : "Check your email for the sign-in link.";
};
$("localOnly").onclick = () => {
  $("login").style.display = "none";
  loadLocal();
};
$("signOut").onclick = async () => {
  await flush();
  await sb.auth.signOut();
  location.reload();
};
if (!FONTS.some((f) => f[0] === S.font)) loadGF(S.font);
if (location.hash.startsWith("#n=")) {
  try {
    localStorage.setItem("inw_pending", location.hash);
  } catch (e) {}
}
apply();
setSideOpen(innerWidth > 800);
(async () => {
  if (CFG.url.startsWith("http") && window.supabase) {
    sb = supabase.createClient(CFG.url, CFG.key);
    const publicToken = location.hash.startsWith("#p=") ? location.hash.slice(3) : "";
    if (publicToken) {
      await openPublicNote(publicToken);
      return;
    }
    const { data } = await sb.auth.getSession();
    if (data.session) {
      if (!uid) startCloud(data.session);
    } else $("login").style.display = "flex";
    sb.auth.onAuthStateChange((ev, s) => {
      if (ev === "SIGNED_IN" && s && !uid) startCloud(s);
    });
  } else loadLocal();
})();

/* ---------- visible rich editor, Markdown storage ---------- */
(function () {
  if (!window.marked || !window.DOMPurify || !window.TurndownService) return;
  const source = $("body"), rich = $("richBody"), bar = $("fmt");
  const converter = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  if (window.turndownPluginGfm) converter.use(window.turndownPluginGfm.gfm);
  converter.addRule("bold", {
    filter: (node) => {
      if (["B", "STRONG"].includes(node.nodeName)) return true;
      if (node.nodeName !== "SPAN") return false;
      const weight = node.style.fontWeight;
      return weight === "bold" || Number(weight) >= 600;
    },
    replacement: (text) => text ? `**${text}**` : "",
  });
  converter.addRule("strikethrough", { filter: ["del", "s", "strike"], replacement: (text) => "~~" + text + "~~" });
  converter.addRule("underline", { filter: ["u"], replacement: (text) => "<u>" + text + "</u>" });
  let syncing = false;
  function showMarkdown() {
    if (syncing) return;
    const cs = getSelection();
    if (review && cs && !cs.isCollapsed && rich.contains(cs.anchorNode)) return; // don't destroy an active selection
    const html = marked.parse(source.value || "", { gfm: true, breaks: false });
    const safe = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    if (rich.innerHTML !== safe) rich.innerHTML = safe;
    rich.querySelectorAll("a[href]").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
    if (typeof paintRich === "function") paintRich();
  }
  function saveMarkdown() {
    syncing = true;
    source.value = converter.turndown(rich.innerHTML).replace(/\n{3,}/g, "\n\n").trimEnd();
    // Do not rebuild the editable DOM here: doing so resets the caret each keystroke.
    source.dispatchEvent(new Event("input", { bubbles: true }));
    syncing = false;
  }
  function markdownLike(text) {
    return /(?:^|\n)\s{0,3}(?:#{1,6}\s|>\s?|[-+*]\s+|\d+\.\s+|```|~~~)|\*\*\S[\s\S]*?\S\*\*|(?<!\*)\*\S[^\n]*?\S\*(?!\*)|__\S[\s\S]*?\S__|~~\S[\s\S]*?\S~~|`[^`\n]+`|\[[^\]\n]+\]\([^\s)]+\)|!\[[^\]]*\]\([^\s)]+\)|(?:^|\n)\s*\|?.+\|.+\|?\s*(?:\n|$)/.test(text);
  }
  function insertPasteHtml(html) {
    const template = document.createElement("template");
    template.innerHTML = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    template.content.querySelectorAll("a[href]").forEach((a) => {
      try {
        const url = new URL(a.getAttribute("href"), location.href);
        if (!["http:", "https:", "mailto:"].includes(url.protocol)) {
          a.removeAttribute("href");
          return;
        }
        a.href = url.href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      } catch (e) { a.removeAttribute("href"); }
    });
    const selection = getSelection();
    if (!selection || !selection.rangeCount || !rich.contains(selection.anchorNode)) {
      rich.focus();
      const range = document.createRange();
      range.selectNodeContents(rich);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const nodes = [...template.content.childNodes];
    range.insertNode(template.content);
    if (nodes.length) {
      range.setStartAfter(nodes[nodes.length - 1]);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    saveMarkdown();
  }
  function visibleSourceMap() {
    const text = source.value, map = [];
    let i = 0, lineStart = true;
    while (i < text.length) {
      if (lineStart) {
        const prefix = /^(?: {0,3}(?:#{1,6}\s+|>\s?|[-+*]\s+|\d+\.\s+))/.exec(text.slice(i));
        if (prefix) i += prefix[0].length;
        lineStart = false;
      }
      if (text[i] === "[" && !text.startsWith("![", i)) {
        const close = text.indexOf("](", i + 1), end = close < 0 ? -1 : text.indexOf(")", close + 2);
        if (end >= 0) {
          i++;
          while (i < close) map.push(i++);
          i = end + 1;
          continue;
        }
      }
      const marker = /^(?:\*{1,3}|_{1,3}|~~|`{1,3})/.exec(text.slice(i));
      if (marker) { i += marker[0].length; continue; }
      const ch = text[i];
      map.push(i++);
      if (ch === "\n") lineStart = true;
    }
    map.push(text.length);
    return map;
  }
  function sourceOffset(node, offset) {
    const range = document.createRange();
    range.selectNodeContents(rich);
    try { range.setEnd(node, offset); } catch (e) { return source.value.length; }
    return visibleSourceMap()[range.toString().length] ?? source.value.length;
  }
  function syncSelection() {
    const sel = getSelection();
    if (!sel || !sel.anchorNode || !rich.contains(sel.anchorNode)) return;
    source.selectionStart = sourceOffset(sel.anchorNode, sel.anchorOffset);
    source.selectionEnd = sourceOffset(sel.focusNode, sel.focusOffset);
  }
  /* ---- align rendered text nodes to Markdown source ---- */
  const SKIP = "\\*_~`#>[]()!|-+ \t\n\r";
  function leadLen(src, p) {
    if (p !== 0 && src[p - 1] !== "\n") return 0;
    const m = /^(?: {0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-+*][ \t]+|\d+[.)][ \t]+|(?:`{3,}|~{3,})[^\n]*\n|\|[ \t]*))/.exec(src.slice(p, p + 200));
    return m ? m[0].length : 0;
  }
  function alignText() {
    const src = source.value, n = src.length, out = [];
    const w = document.createTreeWalker(rich, NodeFilter.SHOW_TEXT);
    let j = 0, node;
    while ((node = w.nextNode())) {
      const t = node.nodeValue, idx = new Array(t.length).fill(-1);
      if (/^\s*$/.test(t) && t.includes("\n")) { out.push({ node, idx }); continue; }
      for (let k = 0; k < t.length; k++) {
        const c = t[k];
        let p = j;
        while (p < n) {
          p += leadLen(src, p);
          if (src[p] === c) break;
          if (src[p] === "]" && src[p + 1] === "(") {
            const e = src.indexOf(")", p + 2);
            if (e < 0) break;
            p = e + 1;
            continue;
          }
          if (!SKIP.includes(src[p])) break;
          p++;
        }
        if (p < n && src[p] === c) { idx[k] = p; j = p + 1; }
        else {
          const q = src.indexOf(c, j);
          if (q >= 0 && q - j < 400) { idx[k] = q; j = q + 1; }
        }
      }
      out.push({ node, idx });
    }
    return out;
  }
  // Current DOM selection -> {s,e} offsets in the Markdown source (caret => s===e)
  window.__richSel = function () {
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return null;
    if (sel.isCollapsed) {
      const nd = sel.anchorNode;
      if (!nd || nd.nodeType !== 3 || !rich.contains(nd)) return null;
      const ent = alignText().find((x) => x.node === nd);
      if (!ent) return null;
      const k = sel.anchorOffset;
      const i = ent.idx[k] >= 0 ? ent.idx[k] : k > 0 && ent.idx[k - 1] >= 0 ? ent.idx[k - 1] + 1 : -1;
      return i < 0 ? null : { s: i, e: i };
    }
    const r = sel.getRangeAt(0);
    if (!rich.contains(r.commonAncestorContainer)) return null;
    let s = -1, e = -1;
    for (const { node, idx } of alignText()) {
      if (!r.intersectsNode(node)) continue;
      const a = node === r.startContainer ? r.startOffset : 0;
      const z = node === r.endContainer ? r.endOffset : node.nodeValue.length;
      for (let k = a; k < z; k++) if (idx[k] >= 0) { if (s < 0) s = idx[k]; e = idx[k] + 1; }
    }
    if (s < 0) return null;
    const v = source.value;
    while (s < e && /\s/.test(v[s])) s++;
    while (e > s && /\s/.test(v[e - 1])) e--;
    return e > s ? { s, e } : null;
  };
  // Source ranges [[s,e],...] -> DOM Ranges (for highlighting)
  window.__richRanges = function (list) {
    const al = alignText();
    return list.map(([s, e]) => {
      let a = null, z = null;
      for (const { node, idx } of al)
        for (let k = 0; k < idx.length; k++) {
          const i = idx[k];
          if (i >= s && i < e) { if (!a) a = [node, k]; z = [node, k + 1]; }
        }
      if (!a) return null;
      const r = document.createRange();
      r.setStart(...a);
      r.setEnd(...z);
      return r;
    });
  };
  const oldLoadDoc = loadDoc;
  loadDoc = function (id) { oldLoadDoc(id); showMarkdown(); };
  const oldSetBody = setBody;
  setBody = function (value) { oldSetBody(value); showMarkdown(); };
  const originalAfterRemote = afterRemote;
  afterRemote = function () {
    const focused = document.activeElement === rich;
    originalAfterRemote();
    if (!focused) showMarkdown();
  };
  const oldApplyRO = applyRO;
  applyRO = function () { oldApplyRO(); rich.contentEditable = source.readOnly && !review ? "false" : "true"; };
  const nativeFocus = source.focus.bind(source);
  source.focus = function (options) { if (document.documentElement.classList.contains("rich-mode")) rich.focus(options); else nativeFocus(options); };
  rich.addEventListener("input", saveMarkdown);
  rich.addEventListener("keyup", syncSelection);
  rich.addEventListener("mouseup", syncSelection);
  rich.addEventListener("touchend", syncSelection, { passive: true });
  rich.addEventListener("paste", (event) => {
    event.preventDefault();
    const clipboard = event.clipboardData;
    const text = clipboard?.getData("text/plain") || "";
    const html = clipboard?.getData("text/html") || "";
    if (text && markdownLike(text)) {
      insertPasteHtml(marked.parse(text, { gfm: true, breaks: false }));
    } else if (html) {
      insertPasteHtml(html);
    } else if (text) {
      insertPasteHtml(marked.parse(text, { gfm: true, breaks: false }));
    }
  });
  function format(action) {
    if (source.readOnly) return;
    const savedRange = contextRange;
    contextRange = null;
    rich.focus();
    const selection = getSelection();
    if (savedRange && rich.contains(savedRange.commonAncestorContainer)) {
      selection.removeAllRanges();
      selection.addRange(savedRange);
    }
    const selectedText = selection ? selection.toString() : "";
    if (action === "h") document.execCommand("formatBlock", false, "h2");
    else if (action === "q") document.execCommand("formatBlock", false, "blockquote");
    else if (action === "s") document.execCommand("insertHTML", false, "<hr>");
    else if (action === "u") document.execCommand("underline");
    else if (action === "c") {
      const code = document.createElement("code");
      code.textContent = selectedText || "code";
      if (selection && selection.rangeCount) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(code);
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
      } else document.execCommand("insertHTML", false, code.outerHTML);
    } else if (action === "p") {
      const pre = document.createElement("pre"), code = document.createElement("code");
      code.textContent = selectedText || "code";
      pre.append(code);
      if (selection && selection.rangeCount) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(pre);
        range.setStart(code.firstChild, code.textContent.length);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      } else document.execCommand("insertHTML", false, pre.outerHTML);
    } else if (action === "a") {
      const href = prompt("Link URL");
      if (href) {
        try {
          const url = new URL(href, location.href);
          if (["http:", "https:", "mailto:"].includes(url.protocol)) {
            document.execCommand("createLink", false, url.href);
            rich.querySelectorAll("a[href]").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
          }
        } catch (e) {}
      }
    } else if (action === "t") {
      document.execCommand("insertHTML", false,
        "<table><thead><tr><th>Column 1</th><th>Column 2</th></tr></thead><tbody><tr><td></td><td></td></tr></tbody></table><p><br></p>");
    }
    else document.execCommand(({ b: "bold", i: "italic", x: "strikeThrough", l: "insertUnorderedList", o: "insertOrderedList" })[action]);
    saveMarkdown();
  }
  let contextRange = null;
  const contextMenu = document.createElement("div");
  contextMenu.id = "markdownContextMenu";
  contextMenu.setAttribute("role", "menu");
  contextMenu.setAttribute("aria-label", "Markdown formatting");
  contextMenu.innerHTML = [
    ["b", "Bold", "⌘B", "<strong>B</strong>"], ["i", "Italic", "⌘I", "<em>I</em>"], ["u", "Underline", "⌘U", "<u>U</u>"],
    ["h", "Heading", "", "H"], ["q", "Block quote", "", "❝"], ["l", "Bulleted list", "", "☷"],
    ["o", "Numbered list", "", "1."], ["c", "Inline code", "", "&lt;/&gt;"], ["p", "Code block", "", "▤"],
    ["a", "Insert link", "", "↗"], ["t", "Insert table", "", "▦"], ["s", "Scene break", "", "⁂"],
  ].map(([action, label, shortcut, icon]) => `<button type="button" role="menuitem" data-f="${action}"><span class="context-icon" aria-hidden="true">${icon}</span><span class="context-label">${label}</span><small>${shortcut}</small></button>`).join("");
  document.body.append(contextMenu);
  function closeContextMenu() {
    contextMenu.classList.remove("open");
    contextMenu.classList.remove("more-only");
    contextMenu.setAttribute("aria-hidden", "true");
  }
  function rememberRichSelection() {
    const selection = getSelection();
    contextRange = selection?.rangeCount && rich.contains(selection.anchorNode)
      ? selection.getRangeAt(0).cloneRange()
      : null;
  }
  function openContextMenuAt(x, y, moreOnly = false) {
    contextMenu.style.left = "0px";
    contextMenu.style.top = "0px";
    contextMenu.classList.toggle("more-only", moreOnly);
    contextMenu.classList.add("open");
    contextMenu.setAttribute("aria-hidden", "false");
    const rect = contextMenu.getBoundingClientRect(), gap = 8;
    contextMenu.style.left = `${Math.max(gap, Math.min(x, innerWidth - rect.width - gap))}px`;
    contextMenu.style.top = `${Math.max(gap, Math.min(y, innerHeight - rect.height - gap))}px`;
  }
  rich.addEventListener("contextmenu", (event) => {
    if (source.readOnly || review || rich.contentEditable !== "true") return;
    event.preventDefault();
    rememberRichSelection();
    openContextMenuAt(event.clientX, event.clientY);
  });
  contextMenu.addEventListener("mousedown", (event) => event.preventDefault());
  contextMenu.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-f]");
    if (!button) return;
    closeContextMenu();
    format(button.dataset.f);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!contextMenu.contains(event.target)) closeContextMenu();
  });
  function openMoreMenu(button) {
    rememberRichSelection();
    const rect = button.getBoundingClientRect();
    openContextMenuAt(rect.right, rect.top - 8, true);
  }
  function runToolbarAction(button) {
    if (button.hasAttribute("data-more")) openMoreMenu(button);
    else format(button.dataset.f);
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeContextMenu();
  });
  function linkifyTypedUrl() {
    const selection = getSelection();
    const node = selection?.anchorNode;
    if (!node || node.nodeType !== Node.TEXT_NODE || selection.anchorOffset === 0) return false;
    if (node.parentElement?.closest("a[href]")) return false;
    const before = node.textContent.slice(0, selection.anchorOffset);
    const match = /(?:^|\s)(https?:\/\/[^\s<>]+)(\s)$/.exec(before);
    if (!match) return false;
    const raw = match[1].replace(/[),.!?;:]+$/, "");
    let url;
    try { url = new URL(raw); } catch (e) { return false; }
    if (!["http:", "https:"].includes(url.protocol)) return false;
    const urlStart = match.index + match[0].indexOf(match[1]);
    const trailingSpaceStart = selection.anchorOffset - 1;
    const range = document.createRange();
    range.setStart(node, urlStart);
    range.setEnd(node, trailingSpaceStart);
    const anchor = document.createElement("a");
    anchor.href = url.href;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.textContent = raw;
    range.deleteContents();
    range.insertNode(anchor);
    const tail = document.createTextNode(" ");
    const punctuation = match[1].slice(raw.length);
    tail.textContent = punctuation + " ";
    anchor.after(tail);
    range.setStart(tail, tail.textContent.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }
  rich.addEventListener("input", () => { if (linkifyTypedUrl()) saveMarkdown(); });
  rich.addEventListener("click", (event) => {
    if (!source.readOnly && event.target.closest("a[href]")) event.preventDefault();
  });
  let ignoreClickUntil = 0;
  bar.addEventListener("click", (event) => {
    if (Date.now() < ignoreClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    const button = event.target.closest("button[data-f]");
    const moreButton = event.target.closest("button[data-more]");
    if (!button && !moreButton) return;
    event.stopImmediatePropagation();
    runToolbarAction(button || moreButton);
  }, true);
  bar.addEventListener("touchend", (event) => {
    const button = event.target.closest("button[data-f], button[data-more]");
    if (!button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    ignoreClickUntil = Date.now() + 700;
    runToolbarAction(button);
  }, { capture: true, passive: false });
  rich.addEventListener("keydown", (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const action = event.key.toLowerCase();
    if (!["b", "i", "u"].includes(action)) return;
    event.preventDefault();
    format(action);
  });
  rich.addEventListener("beforeinput", (event) => { if (review || source.readOnly) event.preventDefault(); });
  let selectionTimer = 0, pointerSelecting = false;
  function syncRichSelectionToolbar() {
    if (!document.documentElement.classList.contains("rich-mode")) return;
    const selection = getSelection();
    const selected = document.activeElement === rich && !source.readOnly && !review &&
      selection && !selection.isCollapsed && rich.contains(selection.anchorNode) &&
      rich.contains(selection.focusNode);
    if (selected) {
      // Mapping the visible selection to Markdown offsets scans the full note.
      // Do that once after selection settles, not for every drag event.
      syncSelection();
      if (!bar.classList.contains("show")) bar.classList.add("show");
    } else if (!pointerSelecting && bar.classList.contains("show")) {
      bar.classList.remove("show");
    }
  }
  function scheduleRichSelectionSync(delay = 90) {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(syncRichSelectionToolbar, delay);
  }
  document.addEventListener("selectionchange", () => {
    if (!document.documentElement.classList.contains("rich-mode")) return;
    scheduleRichSelectionSync();
  }, true);
  rich.addEventListener("pointerdown", (event) => {
    if (event.button === 0) pointerSelecting = true;
  });
  document.addEventListener("pointerup", () => {
    if (!pointerSelecting) return;
    pointerSelecting = false;
    scheduleRichSelectionSync(40);
  });
  rich.addEventListener("keyup", () => scheduleRichSelectionSync(0));
  rich.addEventListener("input", () => scheduleRichSelectionSync());
  document.documentElement.classList.add("rich-mode");
  showMarkdown();
  applyRO();
})();

/* ---------- formatting (markdown marks) ---------- */
(function () {
  const b = $("body"),
    bar = $("fmt");
  let ls = 0,
    le = 0;
  function edit(a, z, text, sa, sz) {
    b.focus();
    b.setSelectionRange(a, z);
    let ok = false;
    try {
      ok = document.execCommand("insertText", false, text);
    } catch (e) {}
    if (!ok) {
      b.setRangeText(text, a, z, "end");
      b.dispatchEvent(new Event("input", { bubbles: true }));
    }
    b.setSelectionRange(sa, sz);
  }
  function wrapped(v, s, e, m) {
    const L = m.length;
    if (v.slice(s - L, s) !== m || v.slice(e, e + L) !== m) return false;
    return L === 2 || (v[s - 2] !== "*" && v[e + 1] !== "*");
  }
  function mark(m) {
    let s = ls,
      e = le;
    const v = b.value;
    if (e <= s) return;
    while (s < e && /\s/.test(v[s])) s++;
    while (e > s && /\s/.test(v[e - 1])) e--;
    if (e <= s) return;
    const L = m.length,
      sel = v.slice(s, e);
    if (wrapped(v, s, e, m)) edit(s - L, e + L, sel, s - L, e - L);
    else if (
      sel.length > 2 * L &&
      sel.startsWith(m) &&
      sel.endsWith(m) &&
      (L === 2 || (sel[1] !== "*" && sel[sel.length - 2] !== "*"))
    )
      edit(s, e, sel.slice(L, -L), s, e - 2 * L);
    else edit(s, e, m + sel + m, s + L, e + L);
  }
  function lines() {
    const v = b.value;
    let s = ls,
      e = le;
    if (e > s && v[e - 1] === "\n") e--;
    const a = v.lastIndexOf("\n", s - 1) + 1;
    let z = v.indexOf("\n", e);
    if (z < 0) z = v.length;
    return [a, z, v.slice(a, z).split("\n")];
  }
  function heading() {
    const [a, z, L] = lines(),
      m = /^(#{1,2}) /.exec(L[0]);
    L[0] = m
      ? m[1].length === 1
        ? "## " + L[0].slice(2)
        : L[0].slice(3)
      : "# " + L[0];
    const t = L.join("\n");
    edit(a, z, t, a, a + t.length);
  }
  function quote() {
    const [a, z, L] = lines(),
      all = L.filter((x) => x.trim()).every((x) => x.startsWith("> "));
    const t = L.map((x) => (!x.trim() ? x : all ? x.slice(2) : "> " + x)).join(
      "\n",
    );
    edit(a, z, t, a, a + t.length);
  }
  function list(kind) {
    const [a, z, L] = lines(),
      re = kind === "ul" ? /^([-*+])\s+/ : /^(\d+)\.\s+/,
      all = L.filter((x) => x.trim()).every((x) => re.test(x));
    let n = 0;
    const t = L.map((x) => {
      if (!x.trim()) return x;
      if (all) return x.replace(re, "");
      return kind === "ul" ? "- " + x : ++n + ". " + x;
    }).join("\n");
    edit(a, z, t, a, a + t.length);
  }
  function scene() {
    const v = b.value;
    let z = v.indexOf("\n", le);
    if (z < 0) z = v.length;
    const t = "\n\n***\n\n";
    edit(z, z, t, z + t.length, z + t.length);
  }
  function run(f) {
    if (b.readOnly) return;
    b.focus();
    b.setSelectionRange(ls, le);
    ({
      b: () => mark("**"),
      i: () => mark("*"),
      x: () => mark("~~"),
      h: heading,
      q: quote,
      s: scene,
      u: () => list("ul"),
      o: () => list("ol"),
    })[f]?.();
  }
  function place() {
    const vv = window.visualViewport,
      kb = vv ? Math.max(0, innerHeight - vv.height - vv.offsetTop) : 0;
    bar.style.bottom = "56px";
  }
  function sync() {
    if (document.documentElement.classList.contains("rich-mode")) return;
    if (document.activeElement === b) {
      ls = b.selectionStart;
      le = b.selectionEnd;
    }
    const on = document.activeElement === b && !b.readOnly && le > ls;
    bar.classList.toggle("show", on);
    if (on) place();
  }
  document.addEventListener("selectionchange", sync);
  b.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== b) bar.classList.remove("show");
    }, 150),
  );
  if (window.visualViewport)
    visualViewport.addEventListener("resize", () => {
      if (bar.classList.contains("show")) place();
    });
  let lt = 0;
  const act = (e) => {
    const t = e.target.closest("button");
    if (t) run(t.dataset.f);
  };
  bar.addEventListener("mousedown", (e) => e.preventDefault());
  bar.addEventListener("touchstart", (e) => e.preventDefault(), {
    passive: false,
  });
  bar.addEventListener(
    "touchend",
    (e) => {
      e.preventDefault();
      lt = Date.now();
      act(e);
    },
    { passive: false },
  );
  bar.addEventListener("click", (e) => {
    if (Date.now() - lt < 600) return;
    act(e);
  });
  b.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || b.readOnly) return;
    const k = e.key.toLowerCase();
    const action = e.shiftKey
      ? {
          Digit7: () => list("ol"),
          Digit8: () => list("ul"),
          x: () => mark("~~"),
        }[e.code === "Digit7" || e.code === "Digit8" ? e.code : k]
      : { b: () => mark("**"), i: () => mark("*") }[k];
    if (!action) return;
    e.preventDefault();
    ls = b.selectionStart;
    le = b.selectionEnd;
    action();
  });
})();

/* ---------- formatted view when at rest ----------
   Only switches to the rendered (markdown-styled) view once the editor
   is actually blurred — never while the cursor is still sitting idle in
   the textarea. That's what previously caused the view to pop in and
   hide the raw textarea mid-sentence (the "flashing/twitching"), and
   made the markdown styling feel broken rather than just late. */
(function () {
  const b = $("body"),
    rd = $("rd");
  let rest = false;
  function run(par, txt, start, fl) {
    const sp = el("span", fl, txt);
    sp.dataset.s = start;
    par.append(sp);
  }
  let openMarker = null;
  function markerClass(marker) {
    return marker === "`"
      ? "code"
      : marker === "~~"
        ? "del"
        : marker.length === 1
          ? "i"
          : "b";
  }
  function inline(par, t, base, fl) {
    if (openMarker) {
      const end = t.indexOf(openMarker);
      const styled = (fl + " " + markerClass(openMarker)).trim();
      if (end < 0) {
        run(par, t, base, styled);
        return;
      }
      if (end) run(par, t.slice(0, end), base, styled);
      const marker = openMarker;
      openMarker = null;
      inline(par, t.slice(end + marker.length), base + end + marker.length, fl);
      return;
    }
    const re =
      /(\*{2,3}|~~|`)(\S(?:.*?\S)?)\1|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
    let last = 0,
      m;
    while ((m = re.exec(t))) {
      if (m.index > last) run(par, t.slice(last, m.index), base + last, fl);
      if (m[3]) {
        const a = document.createElement("a");
        a.href = m[4];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = m[3];
        a.dataset.s = base + m.index;
        par.append(a);
      } else {
        inline(
          par,
          m[2],
          base + m.index + m[1].length,
          (fl + " " + markerClass(m[1])).trim(),
        );
      }
      last = m.index + m[0].length;
    }
    const tail = t.slice(last);
    const unmatched = /(`|~~|\*{1,3})(?=\S)/.exec(tail);
    if (unmatched) {
      const at = last + unmatched.index;
      if (at > last) run(par, t.slice(last, at), base + last, fl);
      const marker = unmatched[1];
      openMarker = marker;
      run(
        par,
        t.slice(at + marker.length),
        base + at + marker.length,
        (fl + " " + markerClass(marker)).trim(),
      );
    } else if (tail) run(par, tail, base + last, fl);
  }
  function lineEl(L, off) {
    const d = el("div", "l");
    d.dataset.s = off;
    let m;
    if (L.trim() && /^\s*(\*\s*\*\s*\*|-{3,}|_{3,})\s*$/.test(L)) {
      d.className = "l sb";
      d.textContent = "*  *  *";
      return d;
    }
    if ((m = /^(#{1,2}) (.*)$/.exec(L))) {
      d.className = "l h" + m[1].length;
      inline(d, m[2], off + m[1].length + 1, "");
      return d;
    }
    if ((m = /^>( ?)(.*)$/.exec(L))) {
      d.className = "l q";
      inline(d, m[2], off + 1 + m[1].length, "");
      return d;
    }
    if ((m = /^(\s*)([-*+]) (.*)$/.exec(L))) {
      d.className = "l li";
      d.dataset.s = off;
      run(d, m[2] + " ", off + m[1].length, "bullet");
      inline(d, m[3], off + m[1].length + 2, "");
      return d;
    }
    if ((m = /^(\s*)(\d+)\. (.*)$/.exec(L))) {
      d.className = "l li";
      d.dataset.s = off;
      run(d, m[2] + ". ", off + m[1].length, "bullet");
      inline(d, m[3], off + m[1].length + m[2].length + 2, "");
      return d;
    }
    if (L) inline(d, L, off, "");
    return d;
  }
  function renderRD() {
    const source = b.value;
    if (window.marked && window.DOMPurify) {
      const html = window.marked.parse(source, {
        gfm: true,
        breaks: false,
        async: false,
      });
      rd.innerHTML = window.DOMPurify.sanitize(html, {
        USE_PROFILES: { html: true },
      });
      let searchFrom = 0;
      [...rd.children].forEach((block) => {
        const visible = block.textContent.trim();
        const found = visible ? source.indexOf(visible, searchFrom) : -1;
        block.dataset.s = found < 0 ? searchFrom : found;
        if (found >= 0) searchFrom = found + visible.length;
      });
      rd.querySelectorAll("a[href]").forEach((a) => {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      });
    } else {
      // Keep notes readable if the optional parser CDN is unavailable.
      rd.textContent = source;
    }
    rd.style.top = b.offsetTop + "px";
  }
  const can = () =>
    !rest &&
    !review &&
    !S.focus &&
    !anns.size &&
    b.value.trim() &&
    $("share").style.display !== "flex" &&
    document.activeElement !== b;
  function enterRest() {
    if (!can()) return;
    renderRD();
    rest = true;
    rd.classList.add("on");
    b.classList.add("rest");
    const h = rd.offsetHeight;
    if (h > b.offsetHeight) b.style.height = h + "px";
  }
  function exitRest(off) {
    if (!rest) return;
    rest = false;
    rd.classList.remove("on");
    b.classList.remove("rest");
    if (off != null) {
      b.focus({ preventScroll: true });
      b.setSelectionRange(off, off);
    }
    grow();
  }
  function offsetAt(x, y) {
    let n = null,
      o = 0;
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p) {
        n = p.offsetNode;
        o = p.offset;
      }
    } else if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) {
        n = r.startContainer;
        o = r.startOffset;
      }
    }
    if (!n) return b.value.length;
    const el_ = n.nodeType === 3 ? n.parentElement : n,
      host = el_ && el_.closest("[data-s]");
    if (!host || !rd.contains(host)) return b.value.length;
    const range = document.createRange();
    range.selectNodeContents(host);
    try {
      range.setEnd(n, o);
      return +host.dataset.s + range.toString().length;
    } catch (e) {
      return +host.dataset.s;
    }
  }
  rd.addEventListener("click", (e) => {
    const sl = getSelection();
    if (sl && !sl.isCollapsed && rd.contains(sl.anchorNode)) return;
    exitRest(offsetAt(e.clientX, e.clientY));
  });
  b.addEventListener("focus", () => exitRest());
  b.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== b) enterRest();
    }, 0),
  );
  const _ld = loadDoc;
  loadDoc = function (id) {
    exitRest();
    _ld(id);
    setTimeout(() => {
      if (document.activeElement !== b) enterRest();
    }, 60);
  };
  const _g = grow;
  grow = function () {
    _g();
    if (rest) renderRD();
  };
  const _sb = setBody;
  setBody = function (v) {
    _sb(v);
    if (rest) renderRD();
  };
  $("revBtn").addEventListener("click", () => {
    if (review) exitRest();
    else
      setTimeout(() => {
        if (document.activeElement !== b) enterRest();
      }, 60);
  });
  $("focusBtn").addEventListener("click", () => {
    if (S.focus) exitRest();
  });
  if (b.value.trim())
    setTimeout(() => {
      if (document.activeElement !== b) enterRest();
    }, 300);
})();

(function () {
  const _a = apply;
  apply = function () {
    _a();
    root.classList.toggle("tw", !!S.focus);
  };
})();

/* ---------- keep the caret clear of the mobile keyboard ---------- */
(function () {
  const vv = window.visualViewport,
    m = $("main"),
    b = $("body");
  let mir = null;
  function fit() {
    if (!vv) return;
    root.style.setProperty("--vvh", vv.height + "px");
    document.body.style.transform =
      vv.offsetTop > 0 ? "translateY(" + vv.offsetTop + "px)" : "";
  }
  function caretTop() {
    if (!mir) {
      mir = document.createElement("div");
      mir.setAttribute("aria-hidden", "true");
      mir.style.cssText =
        "position:absolute;visibility:hidden;left:-9999px;top:0;white-space:pre-wrap;overflow-wrap:break-word;padding:0";
      document.body.append(mir);
    }
    const cs = getComputedStyle(b);
    for (const p of [
      "fontFamily",
      "fontSize",
      "fontWeight",
      "lineHeight",
      "letterSpacing",
      "wordSpacing",
      "tabSize",
    ])
      mir.style[p] = cs[p];
    mir.style.width = b.clientWidth + "px";
    mir.textContent = b.value.slice(0, b.selectionStart);
    const mk = document.createElement("span");
    mk.textContent = "\u200b";
    mir.append(mk);
    return mk.offsetTop;
  }
  function keepCaret() {
    if (document.activeElement !== b || b.selectionStart !== b.selectionEnd)
      return;
    const lh = parseFloat(getComputedStyle(b).lineHeight) || 30,
      cy =
        b.getBoundingClientRect().top +
        caretTop() +
        lh -
        m.getBoundingClientRect().top,
      vis = m.clientHeight,
      lim = vis * 0.6;
    if (cy > lim) m.scrollTop += cy - lim;
    else if (cy < lh * 2)
      m.scrollTop = Math.max(0, m.scrollTop - (lh * 2 - cy));
  }
  fit();
  if (vv) {
    vv.addEventListener("resize", () => {
      fit();
      setTimeout(keepCaret, 60);
    });
    vv.addEventListener("scroll", fit);
  }
  b.addEventListener("input", () => {
    if (!isDesk()) requestAnimationFrame(keepCaret);
  });
  b.addEventListener("focus", () => {
    if (!isDesk()) setTimeout(keepCaret, 350);
  });
})();
